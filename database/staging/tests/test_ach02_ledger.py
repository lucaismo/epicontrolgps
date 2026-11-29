"""ACH-02L: efeitos SQL reais exclusivamente no socket hermético.

SET LOCAL ROLE/claims testa roles/RLS/ACL, NÃO HTTP/JWT assinado/PostgREST.
Nenhuma conexão Cloud é criada. Evidências fora do checkout, em /tmp/epi-c2-pg.
"""
import concurrent.futures
import json
import subprocess
import sys
import unittest
import uuid
sys.dont_write_bytecode = True
import test_c2 as c2
from test_c2_inventory import Session, wait_blocked, sqlstate

PATCH = c2.ROOT / 'database/staging/c2_corrections/05_ledger_append_only.sql'
SNAPSHOT = c2.DIR / 'ach02_before.json'
EVIDENCE = c2.DIR / 'ach02_evidence.jsonl'
A = 'c0200000-0000-0000-0000-000000000001'
B = 'c0200000-0000-0000-0000-000000000002'
OFF = 'c0200000-0000-0000-0000-000000000003'
AWAY = 'c0200000-0000-0000-0000-000000000004'
E1 = 'd0200000-0000-0000-0000-000000000001'
E2 = 'd0200000-0000-0000-0000-000000000002'


def val(q):
    return c2.sql(q).stdout.strip()


def stock(e=E1):
    return int(val(f"SELECT estoque_atual FROM public.epis WHERE id='{e}'"))


def effects():
    return val("SELECT (SELECT count(*) FROM public.movimentacoes)||'|'||(SELECT count(*) FROM public.movimentacoes_cancelamentos)||'|'||(SELECT count(*) FROM public.auditoria)")


def transaction(uid, q, role='authenticated', commit=False, check=True):
    assert role in ('authenticated', 'anon', 'service_role')
    claims = json.dumps({'role': role, **({'sub': uid} if uid else {})})
    return c2.sql(f"BEGIN; SET LOCAL ROLE {role}; SELECT set_config('request.jwt.claims','{claims}',true); {q}; "
                  + ('COMMIT;' if commit else 'SET CONSTRAINTS ALL IMMEDIATE; ROLLBACK;'), check)


def edit(m, e=E1, qty=3, dest=None):
    # Cinco nomes históricos; sexto omitido exercita o default SQL real.
    return (f"SELECT public.editar_entrega(p_mov_id=>'{m}',p_epi_id=>'{e}',p_quantidade=>{qty},"
            "p_data_movimentacao=>NULL,p_observacao=>'ACH02 retificação'"
            + (f",p_colaborador_id=>'{dest}'" if dest else '') + ')')


def cancel(m, user=c2.ADMIN2):
    return f"SELECT public.excluir_entrega(p_mov_id=>'{m}',p_usuario=>'{user}')"


def child(m):
    return val(f"SELECT id FROM public.movimentacoes WHERE retifica_movimentacao_id='{m}'")


def delivery(colab=A, epi=E1, qty=2):
    m = str(uuid.uuid4())
    # Fixture local privilegiada: sem troca automática, evento passa pelos triggers.
    c2.sql(f"INSERT INTO public.movimentacoes(id,tipo,epi_id,colaborador_id,quantidade,usuario_responsavel) "
           f"VALUES('{m}','entrega','{epi}','{colab}',{qty},'{c2.ADMIN}')")
    return m


def snapshot():
    result = {}
    for tbl in ('movimentacoes','epis','colaboradores','auditoria','inventarios','inventario_itens'):
        result[tbl] = json.loads(val(f"SELECT coalesce(json_agg(t ORDER BY id),'[]') FROM public.{tbl} t"))
    return result


def evidence(data):
    with EVIDENCE.open('a') as f:
        f.write(json.dumps(data, ensure_ascii=False) + '\n')
    print('EVIDENCIA ACH02', json.dumps(data, ensure_ascii=False), flush=True)


class Ledger(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Default de estoque 0; abastecimento via RPC legítima, nunca saldo inventado.
        c2.sql(f"""INSERT INTO public.colaboradores(id,nome,matricula,funcao,status) VALUES
          ('{A}','ACH02 A','820001','Operador','ativo'),('{B}','ACH02 B','820002','Operador','ativo'),
          ('{OFF}','ACH02 Desligado','820003','Operador','desligado'),('{AWAY}','ACH02 Afastado','820004','Operador','afastado');
          INSERT INTO public.epis(id,nome,categoria) VALUES ('{E1}','ACH02 Capacete','Cabeça'),('{E2}','ACH02 Botina','Pés');""")
        transaction(c2.ADMIN, c2.entry(qty='10000', epi=E1)+';'+c2.entry(qty='10000', epi=E2), commit=True)

    def deny(self, r, state):
        self.assertNotEqual(r.returncode, 0, 'Operação proibida foi aceita')
        self.assertIn(state, r.stderr, r.stderr)

    def test_01_authorization_and_allowed_profiles(self):
        m = delivery()
        for uid in (None,c2.NO_ROLE,c2.LIDER,c2.UNKNOWN):
            with self.subTest(uid=uid):
                self.deny(transaction(uid, edit(m), check=False), '42501')
                self.deny(transaction(uid, cancel(m), check=False), '42501')
        for uid in (c2.ADMIN,c2.TECH,c2.ALMOX):
            with self.subTest(allowed=uid):
                r=transaction(uid, edit(m)+f"; SELECT usuario_responsavel FROM public.movimentacoes WHERE retifica_movimentacao_id='{m}'")
                self.assertEqual(r.stdout.strip().splitlines()[-1],uid)
        for uid in (c2.TECH,c2.ALMOX,c2.LIDER):
            self.deny(transaction(uid,cancel(m),check=False),'42501')
        r=transaction(c2.ADMIN,cancel(m)+f"; SELECT cancelado_por FROM public.movimentacoes_cancelamentos WHERE movimentacao_id='{m}'")
        self.assertEqual(r.stdout.strip().splitlines()[-1],c2.ADMIN)

    def test_02_active_destination(self):
        m=delivery()
        for dest in (OFF,AWAY):
            with self.subTest(status=dest):
                before=(stock(),effects())
                self.deny(transaction(c2.ADMIN,edit(m,dest=dest),check=False),'23514')
                self.assertEqual((stock(),effects()),before)
        transaction(c2.TECH,edit(m,dest=B),commit=True)
        self.assertEqual(val(f"SELECT colaborador_id FROM public.movimentacoes WHERE retifica_movimentacao_id='{m}'"),B)

    def test_03_missing_destination(self):
        m=delivery()
        self.deny(transaction(c2.ADMIN,edit(m,dest=c2.UNKNOWN),check=False),'P0002')

    def test_04_cancel_atomic_stock_and_audit(self):
        m=delivery(qty=4); before=stock(); original=val(f"SELECT row_to_json(m) FROM public.movimentacoes m WHERE id='{m}'")
        transaction(c2.ADMIN,cancel(m),commit=True)
        self.assertEqual(stock(),before+4)
        self.assertEqual(val(f"SELECT row_to_json(m) FROM public.movimentacoes m WHERE id='{m}'"),original)
        self.assertEqual(val(f"""SELECT c.natureza||'|'||m.tipo||'|'||m.quantidade||'|'||m.eh_compensacao
          FROM public.movimentacoes_cancelamentos c JOIN public.movimentacoes m ON m.id=c.compensacao_mov_id
          WHERE c.movimentacao_id='{m}'"""),'com_estorno|ajuste_entrada|4|true')
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes_vigentes WHERE id='{m}'"),'0')
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes_vigentes WHERE eh_compensacao"),'0')
        self.assertEqual(val(f"""SELECT count(*) FROM public.auditoria a JOIN public.movimentacoes_cancelamentos c
          ON a.registro_id=c.id WHERE c.movimentacao_id='{m}' AND a.tabela='movimentacoes_cancelamentos'
          AND a.operacao='INSERT' AND a.usuario_id='{c2.ADMIN}'"""),'1')

    def test_05_orphan_compensation_rolls_back_at_commit(self):
        before=(stock(),effects())
        self.deny(c2.sql(f"BEGIN; INSERT INTO public.movimentacoes(tipo,epi_id,quantidade,eh_compensacao) VALUES('ajuste_entrada','{E1}',7,true); COMMIT",check=False),'23514')
        self.assertEqual((stock(),effects()),before)

    def test_06_incompatible_compensation_rolls_back(self):
        m=delivery(qty=2)
        for e,q,t in ((E2,2,'ajuste_entrada'),(E1,3,'ajuste_entrada'),(E1,2,'ajuste_saida')):
            with self.subTest(epi=e,qty=q,tipo=t):
                comp=str(uuid.uuid4()); before=(stock(E1),stock(E2),effects())
                r=c2.sql(f"""BEGIN; INSERT INTO public.movimentacoes(id,tipo,epi_id,colaborador_id,quantidade,eh_compensacao,usuario_responsavel)
                  VALUES('{comp}','{t}','{e}','{A}',{q},true,'{c2.ADMIN}');
                  INSERT INTO public.movimentacoes_cancelamentos(movimentacao_id,natureza,compensacao_mov_id,motivo,cancelado_por)
                  VALUES('{m}','com_estorno','{comp}','Teste','{c2.ADMIN}'); COMMIT""",check=False)
                self.deny(r,'23514'); self.assertEqual((stock(E1),stock(E2),effects()),before)

    def test_07_lineage_A_B_C(self):
        m=delivery(qty=2); before=stock()
        transaction(c2.TECH,edit(m,qty=3),commit=True); b=child(m)
        transaction(c2.ALMOX,edit(b,qty=4),commit=True); c=child(b)
        self.assertTrue(c)
        self.assertEqual(stock(),before-2) # -3+2-4+3
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes WHERE id IN('{m}','{b}','{c}')"),'3')
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes_vigentes WHERE id IN('{m}','{b}','{c}')"),'1')
        self.assertEqual(val(f"SELECT id FROM public.movimentacoes_vigentes WHERE id IN('{m}','{b}','{c}')"),c)
        for parent in (m,b):
            self.deny(transaction(c2.ADMIN,edit(parent),check=False),'23514')
            self.deny(transaction(c2.ADMIN,cancel(parent),check=False),'23514')

    def test_08_duplicates_fail_without_second_stock_effect(self):
        m=delivery(); transaction(c2.ADMIN,cancel(m),commit=True); before=(stock(),effects())
        self.deny(transaction(c2.ADMIN,cancel(m),check=False),'23514')
        self.deny(transaction(c2.ADMIN,edit(m),check=False),'23514')
        self.assertEqual((stock(),effects()),before)

    def test_09_insufficient_stock_atomic_rollback(self):
        m=delivery(); before=(stock(),effects())
        self.deny(transaction(c2.ADMIN,edit(m,qty=999999),check=False),'P0001')
        self.assertEqual((stock(),effects()),before)
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes_cancelamentos WHERE movimentacao_id='{m}'"),'0')
        self.assertEqual(child(m),'')

    def test_10_legacy_unlinked_exchange_fail_closed(self):
        m='e0000000-0000-0000-0000-000000000010'
        before=(effects(),stock('d0000000-0000-0000-0000-000000000004'))
        self.deny(transaction(c2.ADMIN,cancel(m),check=False),'P0002')
        self.deny(transaction(c2.ADMIN,edit(m),check=False),'P0002')
        self.assertEqual((effects(),stock('d0000000-0000-0000-0000-000000000004')),before)
        self.assertEqual(val("SELECT count(*) FROM public.movimentacoes WHERE id='e0000000-0000-0000-0000-000000000011' AND troca_de_movimentacao_id IS NULL"),'1')

    def test_11_ledger_and_satellite_immutable_even_for_owner(self):
        m=delivery(); transaction(c2.ADMIN,cancel(m),commit=True)
        before=(effects(),stock())
        for q in (f"UPDATE public.movimentacoes SET quantidade=9 WHERE id='{m}'",
                  f"DELETE FROM public.movimentacoes WHERE id='{m}'",'TRUNCATE public.movimentacoes CASCADE',
                  f"UPDATE public.movimentacoes_cancelamentos SET motivo='Muda' WHERE movimentacao_id='{m}'",
                  f"DELETE FROM public.movimentacoes_cancelamentos WHERE movimentacao_id='{m}'",'TRUNCATE public.movimentacoes_cancelamentos'):
            with self.subTest(q=q): self.deny(c2.sql('BEGIN;'+q+';ROLLBACK',check=False),'55000')
        self.assertEqual((effects(),stock()),before)

    def test_12_direct_role_writes_denied_including_service(self):
        m=delivery()
        for role in ('anon','authenticated','service_role'):
            for q in (f"INSERT INTO public.movimentacoes(tipo,epi_id,quantidade) VALUES('entrega','{E1}',1)",
                      f"UPDATE public.movimentacoes SET quantidade=5 WHERE id='{m}'",
                      f"DELETE FROM public.movimentacoes WHERE id='{m}'",'TRUNCATE public.movimentacoes CASCADE',
                      f"INSERT INTO public.movimentacoes_cancelamentos(movimentacao_id,natureza,motivo,cancelado_por) VALUES('{m}','anulacao_neutra','Direto','{c2.ADMIN}')",
                      'DELETE FROM public.movimentacoes_cancelamentos','TRUNCATE public.movimentacoes_cancelamentos'):
                with self.subTest(role=role,q=q): self.deny(transaction(c2.ADMIN,q,role,check=False),'42501')
        transaction(c2.ADMIN,edit(m),role='service_role') # definer funciona sem grant de escrita
        self.deny(transaction(None,edit(m),role='service_role',check=False),'42501')
        self.deny(transaction(c2.ADMIN,edit(m),role='anon',check=False),'42501')

    def test_13_historical_rows_unchanged(self):
        before=json.loads(SNAPSHOT.read_text()); after=snapshot()
        for table,rows in before.items():
            index={r['id']:r for r in after[table]}
            for row in rows:
                with self.subTest(table=table,id=row['id']):
                    self.assertIn(row['id'],index)
                    actual={k:index[row['id']][k] for k in row}
                    self.assertEqual(actual,row)
                    if table=='movimentacoes':
                        self.assertIsNone(index[row['id']]['retifica_movimentacao_id'])
                        self.assertIsNone(index[row['id']]['troca_de_movimentacao_id'])
                        self.assertFalse(index[row['id']]['eh_compensacao'])

    def test_14_matrix_four_physical_types(self):
        for tipo,inverse,delta in (('entrega','ajuste_entrada',-2),('entrada_estoque','ajuste_saida',2),
                                  ('ajuste_entrada','ajuste_saida',2),('ajuste_saida','ajuste_entrada',-2)):
            with self.subTest(tipo=tipo):
                m,comp=str(uuid.uuid4()),str(uuid.uuid4()); before=stock()
                r=c2.sql(f"""BEGIN; INSERT INTO public.movimentacoes(id,tipo,epi_id,colaborador_id,quantidade,usuario_responsavel)
                  VALUES('{m}','{tipo}','{E1}','{A}',2,'{c2.ADMIN}');
                  SELECT estoque_atual FROM public.epis WHERE id='{E1}';
                  INSERT INTO public.movimentacoes(id,tipo,epi_id,colaborador_id,quantidade,usuario_responsavel,eh_compensacao)
                  VALUES('{comp}','{inverse}','{E1}','{A}',2,'{c2.ADMIN}',true);
                  INSERT INTO public.movimentacoes_cancelamentos(movimentacao_id,natureza,compensacao_mov_id,motivo,cancelado_por)
                  VALUES('{m}','com_estorno','{comp}','Matriz','{c2.ADMIN}'); SET CONSTRAINTS ALL IMMEDIATE;
                  SELECT estoque_atual FROM public.epis WHERE id='{E1}'; ROLLBACK""")
                self.assertEqual(r.stdout.strip().splitlines(),[str(before+delta),str(before)])
                self.assertEqual(stock(),before)

    def test_15_matrix_five_neutral_types(self):
        for tipo in ('avariado','descarte','troca','perda','roubo'):
            with self.subTest(tipo=tipo):
                m=str(uuid.uuid4()); before=stock()
                r=c2.sql(f"""BEGIN; INSERT INTO public.movimentacoes(id,tipo,epi_id,colaborador_id,quantidade)
                  VALUES('{m}','{tipo}','{E1}','{A}',2);
                  INSERT INTO public.movimentacoes_cancelamentos(movimentacao_id,natureza,motivo,cancelado_por)
                  VALUES('{m}','anulacao_neutra','Matriz neutra','{c2.ADMIN}'); SET CONSTRAINTS ALL IMMEDIATE;
                  SELECT estoque_atual FROM public.epis WHERE id='{E1}'; ROLLBACK""")
                self.assertEqual(r.stdout.strip(),str(before))

    def test_16_consumed_stock_cannot_be_reversed(self):
        e=str(uuid.uuid4()); m=str(uuid.uuid4()); comp=str(uuid.uuid4())
        c2.sql(f"INSERT INTO public.epis(id,nome,categoria) VALUES('{e}','ACH02 consumido','Teste'); INSERT INTO public.movimentacoes(id,tipo,epi_id,quantidade) VALUES('{m}','entrada_estoque','{e}',2); INSERT INTO public.movimentacoes(tipo,epi_id,quantidade) VALUES('entrega','{e}',2)")
        before=effects()
        self.deny(c2.sql(f"BEGIN; INSERT INTO public.movimentacoes(id,tipo,epi_id,quantidade,eh_compensacao) VALUES('{comp}','ajuste_saida','{e}',2,true); COMMIT",check=False),'P0001')
        self.assertEqual(stock(e),0); self.assertEqual(effects(),before)

    def test_17_existing_stock_and_inventory_rpcs_still_work(self):
        inv=str(uuid.uuid4()); before=stock()
        c2.sql(f"INSERT INTO public.inventarios(id,local,responsavel) VALUES('{inv}','ACH02 inventário','{c2.ADMIN}'); INSERT INTO public.inventario_itens(inventario_id,epi_id,quantidade_sistema,quantidade_contada) VALUES('{inv}','{E1}',{before},{before+3})")
        transaction(c2.TECH,f"SELECT public.finalizar_inventario('{inv}','{c2.ADMIN2}')",commit=True)
        self.assertEqual(stock(),before+3)
        self.assertEqual(val(f"SELECT status FROM public.inventarios WHERE id='{inv}'"),'finalizado')
        self.deny(transaction(c2.TECH,f"UPDATE public.inventario_itens SET quantidade_contada=999 WHERE inventario_id='{inv}'",check=False),'23514')
        transaction(c2.ALMOX,c2.entry(qty='2',epi=E1),commit=True); self.assertEqual(stock(),before+5)
        # Retificação não altera o payload cadastral permitido da C2.4.
        transaction(c2.ADMIN,f"UPDATE public.epis SET nome='ACH02 atualizado' WHERE id='{E1}'")
        self.deny(transaction(c2.ADMIN,f"UPDATE public.epis SET estoque_atual=999 WHERE id='{E1}'",check=False),'42501')

    def test_18_reapply_idempotent_and_drift_rejected(self):
        before=(effects(),stock(),val("SELECT json_agg(t ORDER BY oid) FROM (SELECT oid,tgname,tgtype,tgdeferrable,tginitdeferred FROM pg_trigger WHERE tgname LIKE 'ach02_%' OR tgname IN ('trg_validar_cancelamento_defer','trg_validar_compensacao_orfa_defer')) t"))
        r=subprocess.run(c2.PSQL+['-f',str(PATCH)],env=c2.ENV,text=True,capture_output=True)
        self.assertEqual(r.returncode,0,r.stderr)
        self.assertEqual((effects(),stock(),val("SELECT json_agg(t ORDER BY oid) FROM (SELECT oid,tgname,tgtype,tgdeferrable,tginitdeferred FROM pg_trigger WHERE tgname LIKE 'ach02_%' OR tgname IN ('trg_validar_cancelamento_defer','trg_validar_compensacao_orfa_defer')) t")),before)
        c2.sql("ALTER TABLE public.movimentacoes ALTER COLUMN eh_compensacao SET DEFAULT true")
        try:
            r=subprocess.run(c2.PSQL+['-f',str(PATCH)],env=c2.ENV,text=True,capture_output=True)
            self.assertNotEqual(r.returncode,0); self.assertIn('23514',r.stderr)
        finally: c2.sql("ALTER TABLE public.movimentacoes ALTER COLUMN eh_compensacao SET DEFAULT false")

    def test_19_bad_lineage_and_reused_exchange(self):
        m=delivery(); before=(stock(),effects())
        self.deny(c2.sql(f"BEGIN; INSERT INTO public.movimentacoes(tipo,epi_id,colaborador_id,quantidade,retifica_movimentacao_id) VALUES('entrega','{E1}','{A}',1,'{m}'); COMMIT",check=False),'23514')
        self.assertEqual((stock(),effects()),before)
        # Fixture estrutural explícita, sem inventar associação de registros legados.
        t=str(uuid.uuid4()); d=str(uuid.uuid4())
        c2.sql(f"INSERT INTO public.movimentacoes(id,tipo,epi_id,colaborador_id,quantidade) VALUES('{t}','troca','{E2}','{B}',1); INSERT INTO public.movimentacoes(id,tipo,epi_id,colaborador_id,quantidade,troca_de_movimentacao_id) VALUES('{d}','entrega','{E2}','{B}',1,'{t}')")
        self.deny(c2.sql(f"BEGIN; INSERT INTO public.movimentacoes(tipo,epi_id,colaborador_id,quantidade,troca_de_movimentacao_id) VALUES('entrega','{E2}','{B}',1,'{t}'); COMMIT",check=False),'23514')
        self.deny(transaction(c2.ADMIN,edit(d,e=E1),check=False),'23514')
        self.deny(transaction(c2.ADMIN,cancel(d),check=False),'23514')
        transaction(c2.ADMIN,edit(d,e=E2,qty=1),commit=True)
        self.assertEqual(val(f"SELECT troca_de_movimentacao_id FROM public.movimentacoes WHERE retifica_movimentacao_id='{d}'"),t)

    def test_20_guard_rejects_wrong_local_database(self):
        args=[a if a!='epi_c2_staging' else 'postgres' for a in c2.PSQL]
        r=subprocess.run(args+['-f',str(PATCH)],env=c2.ENV,text=True,capture_output=True)
        self.assertNotEqual(r.returncode,0); self.assertIn('fora da lista de permissões',r.stderr)


class LedgerConcurrency(unittest.TestCase):
    def setUp(self): self.sessions=[]
    def tearDown(self):
        for s in self.sessions: s.close()
    def session(self,name):
        s=Session('ach02_'+name); self.sessions.append(s); return s

    def race(self,first,second):
        m=delivery(); before=stock()
        a,b=self.session(first),self.session(second)
        a.begin_as(c2.ADMIN); oa=a.run(edit(m) if first=='edit' else cancel(m))
        self.assertIsNone(sqlstate(oa),oa)
        b.begin_as(c2.ADMIN); k=b.send(edit(m) if second=='edit' else cancel(m))
        block=wait_blocked(b,a); oa+=a.run('COMMIT'); ob=b.wait(k); b.run('ROLLBACK')
        self.assertEqual(sqlstate(ob),'23514',ob)
        self.assertNotIn('40P01',oa+ob); self.assertNotIn('57014',oa+ob)
        self.assertEqual(stock(),before-1 if first=='edit' else before+2)
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes_cancelamentos WHERE movimentacao_id='{m}'"),'1')
        evidence({'scenario':first+' then '+second,'blocking':block,'winner_pid':a.pid,'loser_pid':b.pid,'loser_sqlstate':sqlstate(ob)})

    def test_21_edit_then_cancel(self): self.race('edit','cancel')
    def test_22_cancel_then_edit(self): self.race('cancel','edit')

    def test_23_fifty_real_crossed_transfers(self):
        # 50 conexões/PIDs reais, chamadas enviadas antes de liberar o primeiro lock.
        # Duas direções de colaborador/EPI: a ordem UUID é a mesma em ambas.
        movements=[delivery(A if i%2==0 else B,E1 if i%2==0 else E2) for i in range(50)]
        sessions=[self.session(f'cross_{i}') for i in range(50)]
        self.assertEqual(len({s.pid for s in sessions}),50)
        before=(stock(E1),stock(E2)); pending=[]
        for s in sessions: s.begin_as(c2.ADMIN)
        first=sessions[0].run(edit(movements[0],e=E2,qty=2,dest=B))
        self.assertIsNone(sqlstate(first),first)
        # Estabelece o primeiro waiter antes de enfileirar os demais:
        # pg_blocking_pids pode reportar um soft blocker da fila, não o holder.
        pending.append((sessions[1],sessions[1].send(edit(movements[1],e=E1,qty=2,dest=A))))
        block=wait_blocked(sessions[1],sessions[0])
        for i in range(2,50):
            pending.append((sessions[i],sessions[i].send(edit(movements[i],e=E2 if i%2==0 else E1,qty=2,dest=B if i%2==0 else A))))
        first+=sessions[0].run('COMMIT')
        def finish(pair):
            s,k=pair; out=s.wait(k,timeout=60); out+=s.run('COMMIT'); return s.pid,out
        # Um consumidor por sessão de banco é necessário: com dois consumidores,
        # uma terceira sessão pode deter o lock aguardado sem receber seu COMMIT.
        # São leitores de pipes, não 50 processos executando suítes pesadas.
        with concurrent.futures.ThreadPoolExecutor(max_workers=50) as pool:
            results=list(pool.map(finish,pending))
        for pid,out in results:
            self.assertIsNone(sqlstate(out),f'{pid}: {out}')
            self.assertNotIn('40P01',out); self.assertNotIn('57014',out)
        self.assertEqual((stock(E1),stock(E2)),before)
        ids=','.join("'"+m+"'" for m in movements)
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes_cancelamentos WHERE movimentacao_id IN({ids})"),'50')
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes_vigentes WHERE retifica_movimentacao_id IN({ids})"),'50')
        evidence({'scenario':'50 crossed transfers','pids':[s.pid for s in sessions],'blocking':block,'commits':50,'sqlstates':[],'stock_before':before,'stock_after':(stock(E1),stock(E2))})

    def fifty_mixed(self, winner):
        m=delivery(); before=stock()
        sessions=[self.session(f'mixed_{winner}_{i}') for i in range(50)]
        self.assertEqual(len({s.pid for s in sessions}),50)
        for s in sessions: s.begin_as(c2.ADMIN)
        first=sessions[0].run(edit(m) if winner=='edit' else cancel(m))
        self.assertIsNone(sqlstate(first),first)
        pending=[(sessions[1],sessions[1].send(edit(m)))]
        block=wait_blocked(sessions[1],sessions[0])
        pending.extend((sessions[i],sessions[i].send(edit(m) if i%2 else cancel(m))) for i in range(2,50))
        first+=sessions[0].run('COMMIT')
        def finish(pair):
            s,k=pair; out=s.wait(k,timeout=60); s.run('ROLLBACK'); return s.pid,out
        with concurrent.futures.ThreadPoolExecutor(max_workers=50) as pool:
            results=list(pool.map(finish,pending))
        for pid,out in results:
            self.assertEqual(sqlstate(out),'23514',f'{pid}: {out}')
            self.assertNotIn('40P01',out); self.assertNotIn('57014',out)
        self.assertEqual(stock(),before-1 if winner=='edit' else before+2)
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes_cancelamentos WHERE movimentacao_id='{m}'"),'1')
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes WHERE retifica_movimentacao_id='{m}'"),'1' if winner=='edit' else '0')
        evidence({'scenario':'50 mixed, '+winner+' wins','pids':[s.pid for s in sessions],'blocking':block,
          'commits':1,'rejected_23514':49,'stock_before':before,'stock_after':stock()})

    def test_24_fifty_mixed_cancel_wins(self): self.fifty_mixed('cancel')
    def test_25_fifty_mixed_edit_wins(self): self.fifty_mixed('edit')


if __name__=='__main__':
    identity=val("SELECT current_database(),current_setting('data_directory'),current_setting('port'),current_setting('unix_socket_directories'),current_setting('listen_addresses'),inet_server_addr() IS NULL")
    if identity!='epi_c2_staging|/tmp/epi-c2-pg/data|55433|/tmp/epi-c2-pg||t':
        raise SystemExit('ACH02: destino fora da lista de permissões')
    if sys.argv[1:]==['--snapshot-before']:
        SNAPSHOT.write_text(json.dumps(snapshot(),indent=2)); print('ACH02: histórico local registrado antes do patch')
    else:
        EVIDENCE.write_text(''); unittest.main(verbosity=2)
