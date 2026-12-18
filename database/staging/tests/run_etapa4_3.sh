#!/usr/bin/env bash
set -euo pipefail
# Etapa 4.3: valida Dashboard, Relatórios e MCP por HTTP real (PostgREST local em socket Unix).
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
for tool in initdb pg_ctl psql createdb setpriv python3 flock bun nix; do
  command -v "$tool" >/dev/null || { echo "C2: ferramenta ausente: $tool" >&2; exit 1; }
done
install -d -o 1000 -g 1000 -m 700 "$DIR"
exec 9>"$DIR/runner.lock"
flock -n 9 || { echo 'C2: outro runner está ativo' >&2; exit 1; }
[[ ! -e "$DIR/data" && ! -e "$DIR/.s.PGSQL.$PORT" ]] || { echo 'C2: cluster preexistente rejeitado; inspecione antes de removê-lo' >&2; exit 1; }
: > "$DIR/results_etapa4_3.log"
rm -f -- "$DIR/e43_legado.json" "$DIR/e43_ledger.json"
exec > >(tee -a "$DIR/results_etapa4_3.log") 2>&1
started=0
cleanup() {
  code=${rc:-$?}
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
[[ -f "$MIG" ]] || { echo 'E3: migration consolidada ausente' >&2; exit 1; }
MIG_SHA="$(sha256sum "$MIG" | cut -d' ' -f1)"

# PostgREST local: conecta no socket do cluster descartável e escuta em outro socket Unix.
# Nenhuma porta TCP é aberta; o segredo do JWT é gerado a cada execução e nunca gravado.
POSTGREST="$(HOME=/root nix shell nixpkgs#postgrest -c sh -c 'command -v postgrest')"
[[ -x "$POSTGREST" ]] || { echo 'E3: PostgREST indisponível' >&2; exit 1; }
SOCK="$DIR/postgrest.sock"
E3_JWT_SECRET="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"; export E3_JWT_SECRET
rest_pid=''
rest_stop() { if [[ -n "$rest_pid" ]]; then kill "$rest_pid" 2>/dev/null || true; wait "$rest_pid" 2>/dev/null || true; rest_pid=''; fi; rm -f -- "$SOCK"; }
rest_start() {
  rest_stop
  PGRST_DB_URI="postgres:///$DB?host=$DIR&port=$PORT&user=$USER" PGRST_DB_SCHEMAS=public PGRST_DB_ANON_ROLE=anon \
    PGRST_JWT_SECRET="$E3_JWT_SECRET" PGRST_SERVER_UNIX_SOCKET="$SOCK" PGRST_LOG_LEVEL=warn \
    "$POSTGREST" >> "$DIR/postgrest_etapa4_3.log" 2>&1 &
  rest_pid=$!
  for _ in $(seq 1 100); do [[ -S "$SOCK" ]] && return 0; sleep 0.1; done
  echo 'E3: PostgREST não iniciou' >&2; cat "$DIR/postgrest_etapa4_3.log" >&2; exit 1
}
# Em caso de reprovação o cluster também é parado e descartado (rc guarda o código de saída).
trap 'rc=$?; rest_stop; cleanup' EXIT
: > "$DIR/postgrest_etapa4_3.log"

for f in "$ROOT"/supabase/migrations/*.sql; do "${PSQL[@]}" -q -f "$f" > /dev/null; done
for f in "$ROOT"/drizzle/migrations/*.sql; do "${PSQL[@]}" -q -f "$f" > /dev/null; done
"${PSQL[@]}" -q -f "$T/seed_legacy.sql" > /dev/null
"${PSQL[@]}" -q -f "$C/seed_c2.sql" > /dev/null

echo '== FASE L: banco como o da operação hoje (sem ledger, sem a visão) =='
rest_start
(cd "$ROOT" && E3_FASE=legado E3_SOCK="$SOCK" bun run "$T/etapa4_3_integracao.ts")

echo '== FASE V: mesma base com a migration consolidada aplicada =='
"${PSQL[@]}" -q -1 -f "$MIG"
rest_start
(cd "$ROOT" && E3_FASE=ledger E3_SOCK="$SOCK" bun run "$T/etapa4_3_integracao.ts")
rest_stop
echo '== EQUIVALÊNCIA: mesmos eventos nas duas fases devem dar os mesmos números =='
python3 - "$DIR/e43_legado.json" "$DIR/e43_ledger.json" <<'PY'
import json, sys
a, b = (json.load(open(p)) for p in sys.argv[1:3])
if a != b:
    for k in sorted(set(a) | set(b)):
        if a.get(k) != b.get(k): print(f"DIVERGE {k}:\n  sem ledger: {a.get(k)}\n  com ledger: {b.get(k)}")
    sys.exit(1)
print(f"ok   - {len(a)} grupos de indicadores (Dashboard, Relatórios, MCP) idênticos nas duas fases")
PY
[[ "$(sha256sum "$MIG" | cut -d' ' -f1)" == "$MIG_SHA" ]] || { echo 'E3: migration consolidada foi alterada' >&2; exit 1; }
echo "MIGRATION INALTERADA: sha256=$MIG_SHA"
echo 'APROVADO — Etapa 4.3: Dashboard, Relatórios e MCP validados por HTTP local nas duas fases, com resultados equivalentes; nada remoto; cluster será parado e descartado'
