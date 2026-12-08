#!/usr/bin/env bash
set -euo pipefail
# Etapa 2: valida a migration oficial consolidada no mesmo cluster hermético do run_c2.sh.
# Todas as variáveis PG*, serviços, passwords e credenciais Cloud são descartadas.
# A segunda execução ocorre com um ambiente mínimo, sem ler .env ou pg_service.conf.
if [[ "${C2_HERMETIC:-}" != 1 ]]; then
  exec env -i PATH="$PATH" HOME=/tmp C2_HERMETIC=1 /bin/bash "${BASH_SOURCE[0]}" "$@"
fi
# Binários reais do PostgreSQL primeiro no PATH: via symlink (/usr/bin) o servidor não acha $libdir.
PATH="$(dirname "$(readlink -f "$(command -v initdb)")"):$PATH"; export PATH
unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGPASSWORD PGPASSFILE PGSERVICE PGSERVICEFILE PGOPTIONS
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
readonly DIR=/tmp/epi-c2-pg PORT=55433 DB=epi_c2_staging USER=lovable
[[ "$DIR" == /tmp/epi-c2-pg && "$PORT" == 55433 && "$DB" == epi_c2_staging ]] || exit 1
[[ "$#" == 0 || ( "$#" == 1 && "$1" == --check-only ) ]] || { echo 'C2: argumentos de conexão não permitidos' >&2; exit 1; }
[[ ! -L "$DIR" && ! -L /tmp ]] || { echo 'C2: diretório simbólico rejeitado' >&2; exit 1; }
if [[ -e "$DIR" ]]; then
  [[ -d "$DIR" && "$(realpath "$DIR")" == "$DIR" && "$(stat -c %u "$DIR")" == 1000 ]] || { echo 'C2: diretório inválido' >&2; exit 1; }
fi
if [[ "${1:-}" == --check-only ]]; then
  echo 'ALLOWLIST OK: socket=/tmp/epi-c2-pg porta=55433 diretório=/tmp/epi-c2-pg/data banco=epi_c2_staging; TCP desativado'
  exit 0
fi
for tool in initdb pg_ctl psql createdb dropdb pg_dump setpriv python3 flock node; do
  command -v "$tool" >/dev/null || { echo "C2: ferramenta ausente: $tool" >&2; exit 1; }
done
install -d -o 1000 -g 1000 -m 700 "$DIR"
exec 9>"$DIR/runner.lock"
flock -n 9 || { echo 'C2: outro runner está ativo' >&2; exit 1; }
[[ ! -e "$DIR/data" && ! -e "$DIR/.s.PGSQL.$PORT" ]] || { echo 'C2: cluster preexistente rejeitado; inspecione antes de removê-lo' >&2; exit 1; }
: > "$DIR/results_etapa2.log"
exec > >(tee -a "$DIR/results_etapa2.log") 2>&1
started=0
cleanup() {
  code=$?
  if [[ "$started" == 1 ]]; then
    if setpriv --reuid=1000 --regid=1000 --clear-groups pg_ctl -D "$DIR/data" -m fast -w stop; then
      # Caminho fixo, validado; nenhum rm/drop em conexão externa.
      [[ "$DIR" == /tmp/epi-c2-pg && ! -L "$DIR/data" ]] && rm -rf -- "$DIR/data"
    else
      echo 'C2: falha ao parar o cluster; dados preservados para inspeção' >&2
      code=1
    fi
  fi
  exit "$code"
}
trap cleanup EXIT
setpriv --reuid=1000 --regid=1000 --clear-groups initdb -D "$DIR/data" --username="$USER" --auth=trust --no-locale > "$DIR/initdb.log"
setpriv --reuid=1000 --regid=1000 --clear-groups pg_ctl -D "$DIR/data" -o "-k $DIR -p $PORT -c listen_addresses='' -c unix_socket_permissions=0700" -l "$DIR/postgres.log" -w start
started=1
PSQL=(psql -X -h "$DIR" -p "$PORT" -U "$USER" -v ON_ERROR_STOP=1)
# Primeiro comando é somente leitura: confirma servidor/socket/data dir ANTES do createdb.
actual="$("${PSQL[@]}" -d postgres -Atc "SELECT current_database() || '|' || current_setting('port') || '|' || current_setting('data_directory') || '|' || current_setting('unix_socket_directories') || '|' || current_setting('listen_addresses') || '|' || (inet_server_addr() IS NULL)::text;")"
[[ "$actual" == 'postgres|55433|/tmp/epi-c2-pg/data|/tmp/epi-c2-pg||true' ]] || { echo 'C2: servidor fora da lista de permissões' >&2; exit 1; }
createdb -h "$DIR" -p "$PORT" -U "$USER" "$DB"
PSQL+=(-d "$DB")
actual="$("${PSQL[@]}" -Atc 'SELECT current_database();')"
[[ "$actual" == "$DB" ]] || exit 1
echo "ISOLAMENTO VALIDADO: $DIR | $PORT | $DB | TCP desativado"
"${PSQL[@]}" -q -f "$ROOT/database/staging/tests/bootstrap_supabase_compat.sql" > /dev/null

T="$ROOT/database/staging/tests"; C="$ROOT/database/staging/c2_corrections"
MIG="$ROOT/database/migration_oficial/0004_ach02l_ledger_consolidado.sql"
[[ -f "$MIG" ]] || { echo 'E2: migration consolidada ausente' >&2; exit 1; }
CONN=(-h "$DIR" -p "$PORT" -U "$USER")
dump() { pg_dump "${CONN[@]}" -d "$DB" --schema-only --no-owner -N drizzle > "$DIR/$1"; }
recreate() {
  dropdb "${CONN[@]}" --if-exists "$DB"; createdb "${CONN[@]}" "$DB"
  [[ "$("${PSQL[@]}" -Atc 'SELECT current_database();')" == "$DB" ]] || exit 1
  "${PSQL[@]}" -q -f "$T/bootstrap_supabase_compat.sql" > /dev/null
  for f in "$ROOT"/supabase/migrations/*.sql; do "${PSQL[@]}" -q -f "$f" > /dev/null; done
}
drizzle_plain() { for f in "$ROOT"/drizzle/migrations/*.sql; do "${PSQL[@]}" -q -f "$f" > /dev/null; done; }
seeds() {
  "${PSQL[@]}" -q -f "$T/seed_legacy.sql" > /dev/null
  "${PSQL[@]}" -q -f "$C/seed_c2.sql" > /dev/null
  "${PSQL[@]}" -q -f "$T/test_helpers.sql" > /dev/null
}

echo '== FASE A: referência — patches de staging 01–05 em sequência (como no run_c2.sh) =='
for f in "$ROOT"/supabase/migrations/*.sql; do "${PSQL[@]}" -q -f "$f" > /dev/null; done
drizzle_plain; seeds
for p in 01_containment_rpcs 02_epis_grants_movimentacoes 03_identity_authorship 04_inventario_concurrency 05_ledger_append_only; do
  "${PSQL[@]}" -q -f "$C/$p.sql"; "${PSQL[@]}" -q -f "$C/$p.sql"
done
dump e2_staged.sql

echo '== FASE C: banco limpo com privilégios padrão amplos (ambiente tipo Supabase antigo) =='
recreate; drizzle_plain; seeds
"${PSQL[@]}" -q -c "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;"
"${PSQL[@]}" -q -1 -f "$MIG"
dump e2_defaultprivs.sql

echo '== FASE B: banco limpo, migration consolidada pelo aplicador oficial (drizzle-kit migrate) =='
recreate
# Cópia descartável do diretório de migrations; o journal do projeto NÃO é alterado.
# A conexão é fixa no socket local: nenhuma variável de ambiente ou URL é lida.
W="$DIR/e2_drizzle"; rm -rf -- "$W"; mkdir -p "$W/migrations/meta"
cp "$ROOT"/drizzle/migrations/*.sql "$W/migrations/"
cp "$ROOT/drizzle/migrations/meta/_journal.json" "$W/migrations/meta/"
cat > "$W/drizzle.config.json" <<JSON
{"dialect":"postgresql","out":"./migrations","dbCredentials":{"host":"$DIR","port":$PORT,"user":"$USER","database":"$DB","ssl":false}}
JSON
migrate() { (cd "$W" && node "$ROOT/node_modules/drizzle-kit/bin.cjs" migrate --config=drizzle.config.json); }
applied() { "${PSQL[@]}" -Atc 'SELECT count(*) FROM drizzle.__drizzle_migrations;'; }
migrate
[[ "$(applied)" == 4 ]] || { echo 'E2: migrations oficiais 0000–0003 não aplicadas pelo aplicador' >&2; exit 1; }
seeds
python3 "$T/test_ach02_ledger.py" --snapshot-before
cp "$MIG" "$W/migrations/0004_ach02l_ledger_consolidado.sql"
python3 - "$W/migrations/meta/_journal.json" <<'PY'
import json, sys
p = sys.argv[1]; j = json.load(open(p)); last = j['entries'][-1]
assert len(j['entries']) == 4 and last['idx'] == 3
j['entries'].append({'idx': 4, 'version': last['version'], 'when': last['when'] + 60000,
                     'tag': '0004_ach02l_ledger_consolidado', 'breakpoints': True})
json.dump(j, open(p, 'w'), indent=2)
PY
migrate
[[ "$(applied)" == 5 ]] || { echo 'E2: migration consolidada não registrada pelo aplicador' >&2; exit 1; }
dump e2_consolidated.sql
echo '== Reaplicação pelo aplicador oficial: deve ser nula =='
migrate
[[ "$(applied)" == 5 ]] || { echo 'E2: reaplicação duplicou o registro' >&2; exit 1; }
dump e2_remigrated.sql
echo '== Reexecução direta do SQL (transação única): deve ser idempotente =='
"${PSQL[@]}" -q -1 -f "$MIG"
dump e2_reapplied.sql
echo '== Papel que não é proprietário das tabelas: deve ser rejeitado sem efeito =='
"${PSQL[@]}" -q -c "CREATE ROLE e2_nao_proprietario SUPERUSER NOLOGIN;"
if "${PSQL[@]}" -q -1 -c "SET ROLE e2_nao_proprietario;" -f "$MIG" > "$DIR/e2_reject.log" 2>&1; then
  echo 'E2: aplicação por papel não proprietário foi aceita' >&2; exit 1
fi
grep -q 'ACH-02L: movimentacoes não pertence a e2_nao_proprietario' "$DIR/e2_reject.log" || { cat "$DIR/e2_reject.log" >&2; exit 1; }
"${PSQL[@]}" -q -c "DROP ROLE e2_nao_proprietario;"
dump e2_after_reject.sql

python3 "$T/test_etapa2.py"
python3 "$T/test_ach02_ledger.py"
python3 "$T/test_etapa1.py"
echo 'APROVADO — Etapa 2: migration consolidada equivalente ao staging, ACH-02L e Etapa 1 SQL locais; HTTP não homologado; nada remoto; cluster será parado e descartado'
