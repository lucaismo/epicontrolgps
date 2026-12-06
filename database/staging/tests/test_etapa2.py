"""Etapa 2: a migration oficial consolidada equivale à sequência de patches de staging.

Somente socket hermético local (/tmp/epi-c2-pg). Nenhuma conexão Cloud é criada.
Os dumps comparados são gerados por run_etapa2.sh no mesmo cluster descartável.
"""
import difflib
import json
import re
import sys
import unittest
sys.dont_write_bytecode = True
import test_c2 as c2
from test_ach02_ledger import val

MIG = c2.ROOT / 'database/migration_oficial/0004_ach02l_ledger_consolidado.sql'
REST = ('anon', 'authenticated', 'service_role')
RPC_AUTH = ('public.editar_entrega(uuid,uuid,integer,timestamptz,text,uuid)', 'public.excluir_entrega(uuid,uuid)',
            'public.registrar_entrega_multipla(uuid,jsonb,text,timestamptz,uuid)',
            'public.registrar_entrada_estoque(uuid,integer,text,text,uuid)',
            'public.finalizar_inventario(uuid,uuid)', 'public.excluir_inventario(uuid)')
ATOMIC = 'public.registrar_entrega_atomica(uuid,uuid,integer,text,timestamptz,uuid,text,uuid,integer,text,text)'
ACH02_TRIGGERS = {'ach02_mov_imutavel', 'ach02_mov_truncate', 'ach02_canc_imutavel', 'ach02_canc_truncate',
                  'ach02_evento_insert', 'trg_validar_cancelamento_defer', 'trg_validar_compensacao_orfa_defer',
                  'ach02_cancelamento_auditoria'}


def dump(name, drop_default_privs=False):
    """Dump de schema sem linhas voláteis (\\restrict muda a cada execução do pg_dump)."""
    text = (c2.DIR / name).read_text()
    if drop_default_privs:
        text = re.sub(r'--\n-- Name: DEFAULT PRIVILEGES.*?\n--\n\n(?:ALTER DEFAULT PRIVILEGES[^\n]*\n)+\n*', '', text, flags=re.S)
    return [l for l in text.splitlines() if not l.startswith(('\\restrict', '\\unrestrict'))]


def rows(q):
    return json.loads(val(f"SELECT coalesce(json_agg(t),'[]') FROM ({q}) t"))


class E2Consolidation(unittest.TestCase):
    def same(self, a, b, **kw):
        d = list(difflib.unified_diff(dump(a), dump(b, **kw), a, b, lineterm='', n=1))
        self.assertEqual(d, [], '\n'.join(d[:60]))

    def test_01_schema_equals_staged_patches(self):
        self.assertGreater(len(dump('e2_staged.sql')), 500)
        self.same('e2_staged.sql', 'e2_consolidated.sql')

    def test_02_official_applier_registered_once_and_rerun_is_noop(self):
        self.assertEqual(val('SELECT count(*) FROM drizzle.__drizzle_migrations'), '5')
        self.same('e2_consolidated.sql', 'e2_remigrated.sql')

    def test_03_direct_reexecution_is_idempotent(self):
        self.same('e2_consolidated.sql', 'e2_reapplied.sql')

    def test_04_rejected_application_leaves_no_effect(self):
        self.assertIn('não pertence a e2_nao_proprietario', (c2.DIR / 'e2_reject.log').read_text())
        self.same('e2_consolidated.sql', 'e2_after_reject.sql')
        self.assertEqual(val("SELECT count(*) FROM pg_roles WHERE rolname='e2_nao_proprietario'"), '0')

    def test_05_result_independent_of_default_privileges(self):
        self.assertIn('ALTER DEFAULT PRIVILEGES', (c2.DIR / 'e2_defaultprivs.sql').read_text())
        self.same('e2_consolidated.sql', 'e2_defaultprivs.sql', drop_default_privs=True)

    def test_06_migration_stays_out_of_applied_paths(self):
        journal = json.loads((c2.ROOT / 'drizzle/migrations/meta/_journal.json').read_text())
        self.assertEqual([e['tag'] for e in journal['entries']],
                         ['0000_colaborador_tamanhos', '0001_troca_mesmo_item',
                          '0002_inventarios_local_opcional_descricao', '0003_compras_ajustes_justificativa'])
        self.assertEqual(len(list((c2.ROOT / 'drizzle/migrations').glob('*.sql'))), 4)
        self.assertEqual(len(list((c2.ROOT / 'supabase/migrations').glob('*.sql'))), 16)
        text = MIG.read_text()
        self.assertIsNone(re.search(r'^\s*(BEGIN|COMMIT|ROLLBACK)\s*;', text, re.M | re.I))
        for local in ('lovable', 'epi_c2', '55433', '/tmp/'):
            self.assertNotIn(local, text)

    def test_07_no_legacy_overload_or_destructive_path(self):
        self.assertEqual(val("SELECT string_agg(oid::regprocedure::text, ';') FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname='editar_entrega'"),
                         'editar_entrega(uuid,uuid,integer,timestamp with time zone,text,uuid)')
        self.assertEqual(val("SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname='excluir_entrega'"), '1')
        bad = rows(r"""SELECT p.oid::regprocedure::text AS f FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
          AND p.prosrc ~* '(delete\s+from|update)\s+(only\s+)?(public\.)?(movimentacoes|movimentacoes_cancelamentos)\M'""")
        self.assertEqual(bad, [])

    def test_08_rest_roles_cannot_write_ledger_directly(self):
        for role in REST:
            for tbl in ('public.movimentacoes', 'public.movimentacoes_cancelamentos'):
                self.assertEqual(val(f"""SELECT has_table_privilege('{role}','{tbl}','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
                  OR has_any_column_privilege('{role}','{tbl}','INSERT,UPDATE,REFERENCES')"""), 'f', f'{role}/{tbl}')
            self.assertEqual(val(f"SELECT has_table_privilege('{role}','public.epis','UPDATE') OR has_column_privilege('{role}','public.epis','estoque_atual','UPDATE')"),
                             'f' if role != 'service_role' else val("SELECT has_table_privilege('service_role','public.epis','UPDATE')"), role)
        self.assertEqual(val("SELECT has_table_privilege('anon','public.movimentacoes_cancelamentos','SELECT') OR has_table_privilege('anon','public.movimentacoes_vigentes','SELECT')"), 'f')

    def test_09_execute_matrix(self):
        for f in RPC_AUTH:
            self.assertEqual(val(f"SELECT has_function_privilege('authenticated','{f}','EXECUTE')"), 't', f)
            self.assertEqual(val(f"SELECT has_function_privilege('anon','{f}','EXECUTE')"), 'f', f)
        for role in ('anon', 'authenticated'):
            self.assertEqual(val(f"SELECT has_function_privilege('{role}','{ATOMIC}','EXECUTE')"), 'f', role)
        internal = rows("""SELECT p.oid::regprocedure::text AS f FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
          AND (p.proname LIKE 'ach02\\_%' OR p.proname='trg_validar_inventario_item_status')""")
        self.assertEqual(len(internal), 10, internal)
        for i in internal:
            for role in REST:
                self.assertEqual(val(f"SELECT has_function_privilege('{role}','{i['f']}','EXECUTE')"), 'f', (role, i['f']))

    def test_10_security_definer_owner_and_search_path(self):
        fns = rows("""SELECT p.proname, p.prosecdef, p.proconfig, p.proowner::regrole::text AS owner,
            (SELECT c.relowner::regrole::text FROM pg_class c WHERE c.oid='public.movimentacoes'::regclass) AS tbl_owner
          FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND (p.proname LIKE 'ach02\\_%' OR p.proname IN
            ('editar_entrega','excluir_entrega','registrar_entrega_multipla','registrar_entrega_atomica',
             'registrar_entrada_estoque','finalizar_inventario','excluir_inventario','trg_validar_inventario_item_status'))""")
        self.assertEqual(len(fns), 17, [f['proname'] for f in fns])
        for f in fns:
            self.assertEqual(f['owner'], f['tbl_owner'], f['proname'])
            self.assertTrue(f['proconfig'] and len(f['proconfig']) == 1 and f['proconfig'][0].startswith('search_path='), f)
            if f['proname'] not in ('ach02_tipo_estorno', 'ach02_item_base'):
                self.assertTrue(f['prosecdef'], f['proname'])
            if f['proname'].startswith('ach02_') or f['proname'] in ('editar_entrega', 'excluir_entrega'):
                self.assertEqual(f['proconfig'], ['search_path=pg_catalog, pg_temp'], f['proname'])

    def test_11_triggers_view_and_table(self):
        tg = {r['tgname'] for r in rows("""SELECT t.tgname FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgenabled='O'
          AND t.tgrelid IN ('public.movimentacoes'::regclass,'public.movimentacoes_cancelamentos'::regclass,'public.inventario_itens'::regclass)""")}
        self.assertTrue(ACH02_TRIGGERS | {'trg_aplicar_movimentacao', 'trg_validar_inventario_item_status'} <= tg, tg)
        self.assertEqual(val("SELECT reloptions::text FROM pg_class WHERE oid='public.movimentacoes_vigentes'::regclass"), '{security_invoker=true}')
        self.assertEqual(val("SELECT relrowsecurity FROM pg_class WHERE oid='public.movimentacoes_cancelamentos'::regclass"), 't')

    def test_12_migration_wrote_no_ledger_rows(self):
        snap = json.loads((c2.DIR / 'ach02_before.json').read_text())
        self.assertEqual(val('SELECT count(*) FROM public.movimentacoes_cancelamentos'), '0')
        self.assertEqual(val('SELECT count(*) FROM public.movimentacoes WHERE eh_compensacao OR retifica_movimentacao_id IS NOT NULL OR troca_de_movimentacao_id IS NOT NULL'), '0')
        self.assertTrue(snap)


if __name__ == '__main__':
    identity = val("SELECT current_database(),current_setting('data_directory'),current_setting('port'),current_setting('unix_socket_directories'),current_setting('listen_addresses'),inet_server_addr() IS NULL")
    if identity != 'epi_c2_staging|/tmp/epi-c2-pg/data|55433|/tmp/epi-c2-pg||t':
        raise SystemExit('ETAPA2: destino fora da lista de permissões')
    unittest.main(verbosity=2)
