#!/usr/bin/env bash
set -euo pipefail
# Todas as variáveis PG*, serviços, passwords e credenciais Cloud são descartadas.
# A segunda execução ocorre com um ambiente mínimo, sem ler .env ou pg_service.conf.
if [[ "${C2_HERMETIC:-}" != 1 ]]; then
  exec env -i PATH="$PATH" HOME=/tmp C2_HERMETIC=1 /bin/bash "${BASH_SOURCE[0]}" "$@"
fi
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
for tool in initdb pg_ctl psql createdb setpriv python3 flock; do
  command -v "$tool" >/dev/null || { echo "C2: ferramenta ausente: $tool" >&2; exit 1; }
done
install -d -o 1000 -g 1000 -m 700 "$DIR"
exec 9>"$DIR/runner.lock"
flock -n 9 || { echo 'C2: outro runner está ativo' >&2; exit 1; }
[[ ! -e "$DIR/data" && ! -e "$DIR/.s.PGSQL.$PORT" ]] || { echo 'C2: cluster preexistente rejeitado; inspecione antes de removê-lo' >&2; exit 1; }
: > "$DIR/results.log"
exec > >(tee -a "$DIR/results.log") 2>&1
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
for f in "$ROOT"/supabase/migrations/*.sql "$ROOT"/drizzle/migrations/*.sql; do
  "${PSQL[@]}" -q -f "$f" > /dev/null
done
"${PSQL[@]}" -q -f "$ROOT/database/staging/tests/seed_legacy.sql" > /dev/null
"${PSQL[@]}" -q -f "$ROOT/database/staging/c2_corrections/seed_c2.sql" > /dev/null
"${PSQL[@]}" -q -f "$ROOT/database/staging/tests/test_helpers.sql" > /dev/null
python3 "$ROOT/database/staging/tests/test_c2.py" --snapshot "$DIR/before.json"
"${PSQL[@]}" -q -f "$ROOT/database/staging/c2_corrections/01_containment_rpcs.sql"
# Reaplicação valida idempotência sem recriar funções ou mudar o contrato.
"${PSQL[@]}" -q -f "$ROOT/database/staging/c2_corrections/01_containment_rpcs.sql"
python3 "$ROOT/database/staging/tests/test_c2.py"
python3 "$ROOT/database/staging/tests/test_c2_boundary.py" --snapshot-before
"${PSQL[@]}" -q -f "$ROOT/database/staging/c2_corrections/02_epis_grants_movimentacoes.sql"
python3 "$ROOT/database/staging/tests/test_c2_boundary.py" --snapshot-first
"${PSQL[@]}" -q -f "$ROOT/database/staging/c2_corrections/02_epis_grants_movimentacoes.sql"
python3 "$ROOT/database/staging/tests/test_c2_boundary.py"
# C2.5 Parte A: owner não superuser (alterações de ownership sempre revertidas por ROLLBACK).
python3 "$ROOT/database/staging/tests/test_c2_definer.py"
# C2.5 Parte B: Etapa 3 — identidade e autoria.
python3 "$ROOT/database/staging/tests/test_c2_identity.py" --snapshot-before
"${PSQL[@]}" -q -f "$ROOT/database/staging/c2_corrections/03_identity_authorship.sql"
python3 "$ROOT/database/staging/tests/test_c2_identity.py" --snapshot-first
"${PSQL[@]}" -q -f "$ROOT/database/staging/c2_corrections/03_identity_authorship.sql"
python3 "$ROOT/database/staging/tests/test_c2_identity.py"
python3 "$ROOT/database/staging/tests/test_c2_definer.py"
# Regressões das Etapas 1 e 2 após a Etapa 3.
C2_STAGE=3 python3 "$ROOT/database/staging/tests/test_c2.py"
C2_STAGE=3 python3 "$ROOT/database/staging/tests/test_c2_boundary.py"
# C2.6 / Etapa 4 — concorrência do inventário (aplicado 2x: idempotência).
"${PSQL[@]}" -q -f "$ROOT/database/staging/c2_corrections/04_inventario_concurrency.sql"
"${PSQL[@]}" -q -f "$ROOT/database/staging/c2_corrections/04_inventario_concurrency.sql"
# Regressões C2.3, C2.4 e C2.5 após a Etapa 4 (antes da suíte C2.6, que confirma dados).
C2_STAGE=4 python3 "$ROOT/database/staging/tests/test_c2.py"
C2_STAGE=4 python3 "$ROOT/database/staging/tests/test_c2_boundary.py"
python3 "$ROOT/database/staging/tests/test_c2_definer.py"
python3 "$ROOT/database/staging/tests/test_c2_identity.py"
python3 "$ROOT/database/staging/tests/test_c2_inventory.py"
# ACH-02L só é aplicado DEPOIS de executar integralmente a trilha C2 legada.
# Snapshot de dados antes do patch comprova preservação histórica; testes C2 que
# exigem DELETE legado não são reinterpretados como testes do ledger novo.
# Etapa 1 (B10): reproduz o deadlock por listas invertidas na versão C2.5, ainda sem o
# patch 05. As transações são sempre revertidas; só a massa sintética e o estoque dela ficam.
python3 "$ROOT/database/staging/tests/test_etapa1.py" --deadlock-before
python3 "$ROOT/database/staging/tests/test_ach02_ledger.py" --snapshot-before
"${PSQL[@]}" -q -f "$ROOT/database/staging/c2_corrections/05_ledger_append_only.sql"
"${PSQL[@]}" -q -f "$ROOT/database/staging/c2_corrections/05_ledger_append_only.sql"
python3 "$ROOT/database/staging/tests/test_ach02_ledger.py"
# Etapa 1 (B10 + B04): concorrência da entrega múltipla e vínculo troca -> entrega.
python3 "$ROOT/database/staging/tests/test_etapa1.py"
echo 'APROVADO — C2.3–C2.6, ACH-02L e Etapa 1 SQL locais; HTTP não homologado; cluster será parado e descartado'
