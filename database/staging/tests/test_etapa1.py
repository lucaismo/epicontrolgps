"""Etapa 1 (B10 + B04): concorrência da entrega múltipla e vínculo troca -> entrega.

Somente socket hermético local (/tmp/epi-c2-pg). Nenhuma conexão Cloud é criada.
SET LOCAL ROLE/claims testa roles/RLS/ACL, NÃO HTTP/JWT assinado/PostgREST.

Modos:
  --deadlock-before  roda ANTES do patch 05, contra a versão C2.5 da RPC: reproduz o
                     deadlock por listas invertidas (transações sempre revertidas).
  (sem argumentos)   suíte completa DEPOIS do patch 05.
"""
import concurrent.futures
import datetime
import itertools
import json
import random
import sys
import threading
import unittest
import uuid
sys.dont_write_bytecode = True
import test_c2 as c2
from test_c2_inventory import Session, wait_blocked, sqlstate, new_inv, FIN
from test_ach02_ledger import transaction, edit, cancel, child, val, stock, effects

EVIDENCE = c2.DIR / 'etapa1_evidence.jsonl'
MULTI = 'public.registrar_entrega_multipla(uuid,jsonb,text,timestamptz,uuid)'


def epi(n):
    return f'd1000000-0000-0000-0000-0000000000{n}'


# UUIDs crescentes: A < B < X < Y < Z (a ordem canônica de lock é a ordem de UUID).
A, B, X, Y, Z = epi('0a'), epi('0b'), epi('0c'), epi('0d'), epi('0e')
CAM_M, CAM_G, CAM_GG, CALCA, LUVA = epi('11'), epi('12'), epi('13'), epi('14'), epi('15')
EPIS = {A: ('Etapa1 Capacete', 'E1 Cabeça', None), B: ('Etapa1 Protetor', 'E1 Auditiva', None),
        X: ('Etapa1 Óculos', 'E1 Ocular', None), Y: ('Etapa1 Botina', 'E1 Pés', None),
        Z: ('Etapa1 Máscara', 'E1 Respiratória', None),
        CAM_M: ('Etapa1 Camisa M', 'E1 Vestuário', 'M'), CAM_G: ('Etapa1 Camisa G', 'E1 Vestuário', 'G'),
        CAM_GG: ('Etapa1 Camisa GG', 'E1 Vestuário', 'GG'), CALCA: ('Etapa1 Calça 40', 'E1 Vestuário', '40'),
        LUVA: ('Etapa1 Luva', 'E1 Mãos', None)}
D1 = 'c1000000-0000-0000-0000-f00000000001'
D2 = 'c1000000-0000-0000-0000-f00000000002'
_colab = itertools.count(1)
_tick = itertools.count(1)
BASE = datetime.datetime(2026, 12, 1, 10, 0, 0)
POSSE = ("SUM(CASE WHEN m.tipo::text='entrega' THEN m.quantidade WHEN m.tipo::text IN "
         "('troca','devolucao_normal','avariado','descarte','perda','roubo') THEN -m.quantidade ELSE 0 END)")
VIGENTE = ("NOT m.eh_compensacao AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos c "
           "WHERE c.movimentacao_id=m.id)")


def ts():
    return (BASE + datetime.timedelta(seconds=next(_tick))).strftime('%Y-%m-%dT%H:%M:%SZ')


def rows(q):
    return json.loads(val(f"SELECT coalesce(json_agg(t),'[]') FROM ({q}) t"))


def evidence(data):
    line = json.dumps(data, ensure_ascii=False, default=str)
    with EVIDENCE.open('a') as f:
        f.write(line + '\n')
    print('EVIDENCIA ETAPA1', line, flush=True)


def fixtures():
    """Massa sintética idempotente; estoque abastecido pela RPC legítima de entrada."""
    values = ','.join(f"('{i}','{n}','{c}',{'NULL' if t is None else repr(t)})" for i, (n, c, t) in EPIS.items())
    c2.sql(f"""INSERT INTO public.epis(id,nome,categoria,tamanho) VALUES {values} ON CONFLICT (id) DO NOTHING;
      INSERT INTO public.colaboradores(id,nome,matricula,funcao,status) VALUES
        ('{D1}','Etapa1 Deadlock 1','839901','Operador','ativo'),('{D2}','Etapa1 Deadlock 2','839902','Operador','ativo')
        ON CONFLICT (id) DO NOTHING""")
    for e in EPIS:
        if stock(e) < 500:
            transaction(c2.ADMIN, c2.entry(qty='1000', epi=e), commit=True)


def new_colab():
    n = next(_colab)
    cid = f'c1000000-0000-0000-0000-{n:012d}'
    c2.sql(f"INSERT INTO public.colaboradores(id,nome,matricula,funcao,status) VALUES('{cid}','Etapa1 {n}','{830000 + n}','Operador','ativo')")
    return cid


def multi(colab, items, when=None, obs='Etapa1'):
    payload = json.dumps([{'epi_id': e, 'quantidade': q} for e, q in items])
    return f"SELECT public.registrar_entrega_multipla('{colab}','{payload}'::jsonb,'{obs}','{when or ts()}',NULL)"


def deliver(colab, items, uid=c2.ADMIN, when=None):
    return transaction(uid, multi(colab, items, when), commit=True)


def movs(colab):
    return rows(f"""SELECT m.id,m.tipo::text AS tipo,m.epi_id,m.quantidade,m.troca_de_movimentacao_id AS troca,
      m.retifica_movimentacao_id AS retifica,m.eh_compensacao,m.data_movimentacao,m.observacao,m.usuario_responsavel,
      ({VIGENTE}) AS vigente FROM public.movimentacoes m WHERE m.colaborador_id='{colab}'
      ORDER BY m.data_movimentacao, (m.tipo::text='entrega'), m.id""")


def posse(colab, e):
    return int(val(f"SELECT public.ach02_saldo_posse('{colab}','{e}')"))


def invariants(prefix='c1'):
    """Nenhuma posse negativa; toda troca automática vigente tem exatamente uma entrega vigente."""
    neg = val(f"""SELECT count(*) FROM (SELECT m.colaborador_id,m.epi_id FROM public.movimentacoes m
      WHERE m.colaborador_id::text LIKE '{prefix}%' AND {VIGENTE} GROUP BY 1,2 HAVING {POSSE}<0) x""")
    bad = val(f"""SELECT count(*) FROM public.movimentacoes m WHERE m.colaborador_id::text LIKE '{prefix}%'
      AND m.tipo='troca' AND m.motivo='Substituição automática por nova entrega' AND {VIGENTE}
      AND (SELECT count(*) FROM public.movimentacoes e WHERE e.troca_de_movimentacao_id=m.id
           AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos c WHERE c.movimentacao_id=e.id))<>1""")
    stockneg = val("SELECT count(*) FROM public.epis WHERE estoque_atual<0")
    return neg, bad, stockneg


def log_counts():
    log = (c2.DIR / 'postgres.log').read_text(errors='replace')
    return {'deadlock_detected': log.count('deadlock detected'),
            'statement_timeout': log.count('canceling statement due to statement timeout'),
            'lock_timeout': log.count('canceling statement due to lock timeout')}


def inverted_with_blocker(sessions, fixed, commit):
    """T1=[A,X,B] e T2=[B,Y,A]; uma terceira sessão segura X e Y para forçar a intercalação.

    Versão antiga: T1 trava A e para em X; T2 trava B e para em Y; liberados X/Y, T1 quer B
    e T2 quer A -> ciclo. Versão corrigida: T1 trava A,B (ordem UUID) e para em X; T2 espera A.
    """
    s0, t1, t2 = sessions
    s0.run('BEGIN'); s0.run(f"SELECT 1 FROM public.epis WHERE id IN ('{X}','{Y}') ORDER BY id FOR UPDATE")
    t1.begin_as(c2.ADMIN); k1 = t1.send(multi(D1, [(A, 1), (X, 1), (B, 1)]))
    b1 = wait_blocked(t1, s0)
    t2.begin_as(c2.ADMIN); k2 = t2.send(multi(D2, [(B, 1), (Y, 1), (A, 1)]))
    b2 = wait_blocked(t2, t1 if fixed else s0)
    s0.run('ROLLBACK')
    end = 'COMMIT' if commit else 'ROLLBACK'
    o1 = t1.wait(k1); o1 += t1.run(end)
    o2 = t2.wait(k2); o2 += t2.run(end)
    return {'pids': {'bloqueador': s0.pid, 't1': t1.pid, 't2': t2.pid}, 'bloqueio_t1': b1, 'bloqueio_t2': b2,
            'sqlstates': {'t1': sqlstate(o1), 't2': sqlstate(o2)}}


def deadlock_before():
    src = val(f"SELECT prosrc FROM pg_proc WHERE oid='{MULTI}'::regprocedure")
    assert 'FOR UPDATE' not in src, 'ETAPA1: a demonstração exige a versão C2.5 (sem pré-lock)'
    fixtures()
    before = (effects_before := val("SELECT count(*) FROM public.movimentacoes"), [stock(e) for e in (A, B, X, Y)])
    sessions = [Session('e1_antes_' + n) for n in ('bloq', 't1', 't2')]
    try:
        r = inverted_with_blocker(sessions, fixed=False, commit=False)
    finally:
        for s in sessions:
            s.close()
    states = sorted(str(v) for v in r['sqlstates'].values())
    assert states == ['40P01', 'None'], f'ETAPA1: deadlock esperado na versão antiga, obtido {states}'
    assert (val("SELECT count(*) FROM public.movimentacoes"), [stock(e) for e in (A, B, X, Y)]) == before
    r.update(cenario='ANTES da correção: listas invertidas [A,X,B] x [B,Y,A] na RPC C2.5',
             resultado='deadlock 40P01 reproduzido; uma transação abortada pelo motor; nada persistido')
    evidence(r)
    print('ETAPA1 ANTES: deadlock 40P01 reproduzido na versão C2.5 (transações revertidas)')


class E1Links(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixtures()
        # Histórico legado sintético: trocas SEM vínculo, inseridas como estão na operação antiga.
        cls.leg = new_colab()
        cls.leg_old, cls.leg_pair, cls.leg_troca = (str(uuid.uuid4()) for _ in range(3))
        c2.sql(f"""INSERT INTO public.movimentacoes(id,tipo,epi_id,colaborador_id,quantidade,usuario_responsavel,data_movimentacao,observacao) VALUES
          ('{cls.leg_old}','entrega','{LUVA}','{cls.leg}',1,'{c2.ADMIN}','2026-01-05T08:00:00Z','Legado: entrega antiga'),
          ('{cls.leg_troca}','troca','{LUVA}','{cls.leg}',1,'{c2.ADMIN}','2026-02-01T08:00:00Z','Legado: troca sem vínculo'),
          ('{cls.leg_pair}','entrega','{LUVA}','{cls.leg}',1,'{c2.ADMIN}','2026-02-01T08:00:00Z','Legado: entrega da troca')""")
        cls.leg_rows = cls.legacy_rows()

    @classmethod
    def legacy_rows(cls):
        return val(f"""SELECT json_agg(row_to_json(m) ORDER BY m.id) FROM public.movimentacoes m
          WHERE m.id IN ('{cls.leg_old}','{cls.leg_pair}','{cls.leg_troca}')""")

    def deny(self, r, state, text=None):
        self.assertNotEqual(r.returncode, 0, 'Operação proibida foi aceita')
        self.assertIn(state, r.stderr, r.stderr)
        if text:
            self.assertIn(text, r.stderr, r.stderr)

    def pair(self, colab):
        """Última entrega vigente do colaborador e a troca que ela referencia."""
        d = [m for m in movs(colab) if m['tipo'] == 'entrega' and m['vigente']][-1]
        t = rows(f"SELECT id,tipo::text AS tipo,epi_id,quantidade,colaborador_id,data_movimentacao,motivo,troca_de_movimentacao_id AS troca FROM public.movimentacoes WHERE id='{d['troca']}'") if d['troca'] else []
        return d, (t[0] if t else None)

    def test_01_same_epi_substitution(self):
        c = new_colab(); s = stock(LUVA)
        deliver(c, [(LUVA, 1)])
        self.assertEqual([(m['tipo'], m['troca']) for m in movs(c)], [('entrega', None)])
        deliver(c, [(LUVA, 1)])
        d, t = self.pair(c)
        self.assertEqual((t['tipo'], t['epi_id'], t['quantidade'], d['epi_id']), ('troca', LUVA, 1, LUVA))
        self.assertEqual(d['troca'], t['id'])
        self.assertEqual((posse(c, LUVA), stock(LUVA)), (1, s - 2))

    def test_02_different_sizes_same_model(self):
        c = new_colab(); sm, sg = stock(CAM_M), stock(CAM_G)
        deliver(c, [(CAM_M, 1)]); deliver(c, [(CAM_G, 1)])
        d, t = self.pair(c)
        self.assertEqual((t['epi_id'], d['epi_id'], d['troca']), (CAM_M, CAM_G, t['id']))
        self.assertEqual((posse(c, CAM_M), posse(c, CAM_G)), (0, 1))
        self.assertEqual((stock(CAM_M), stock(CAM_G)), (sm - 1, sg - 1))  # troca não devolve ao estoque

    def test_03_distinct_epis_only_within_business_rule(self):
        c = new_colab(); deliver(c, [(CAM_G, 1)])
        # Outro item da mesma categoria: regra de negócio NÃO substitui; entrega sem vínculo e sinalizada.
        deliver(c, [(CALCA, 1)])
        d, t = self.pair(c)
        self.assertIsNone(t); self.assertIn('Inconsistência de troca', d['observacao'])
        self.assertEqual((posse(c, CAM_G), posse(c, CALCA)), (1, 1))
        # Outro registro do mesmo item (GG): permitido e vinculado.
        deliver(c, [(CAM_GG, 1)])
        d, t = self.pair(c)
        self.assertEqual((t['epi_id'], d['epi_id'], d['troca']), (CAM_G, CAM_GG, t['id']))
        # Vínculo estrutural entre itens diferentes, colaborador diferente, operação diferente
        # ou evento que não é troca: rejeitado pela validação, sem qualquer efeito.
        other = new_colab(); before = (effects(), stock(LUVA), stock(CAM_M))
        tr = str(uuid.uuid4()); when = ts()
        base = f"INSERT INTO public.movimentacoes(id,tipo,epi_id,colaborador_id,quantidade,data_movimentacao) VALUES('{tr}','troca','{CAM_M}','{other}',1,'{when}');"
        link = "INSERT INTO public.movimentacoes(tipo,epi_id,colaborador_id,quantidade,data_movimentacao,troca_de_movimentacao_id) VALUES('entrega','{e}','{c}',1,'{w}','{t}');"
        for label, q, text in (
                ('item diferente', base + link.format(e=LUVA, c=other, w=when, t=tr), 'mesmo item'),
                ('colaborador diferente', base + link.format(e=CAM_G, c=c, w=when, t=tr), 'Vínculo de troca inválido'),
                ('operação diferente', base + link.format(e=CAM_G, c=other, w=ts(), t=tr), 'mesma operação'),
                ('evento não é troca', link.format(e=LUVA, c=self.leg, w=when, t=self.leg_old), 'Vínculo de troca inválido')):
            with self.subTest(label=label):
                self.deny(c2.sql('BEGIN;' + q + 'COMMIT', check=False), '23514', text)
                self.assertEqual((effects(), stock(LUVA), stock(CAM_M)), before)

    def test_04_delivery_without_substitution_keeps_null(self):
        c = new_colab()
        r = deliver(c, [(A, 1), (LUVA, 2)])
        self.assertEqual(r.stdout.strip().splitlines()[-1], '2')
        self.assertEqual([(m['tipo'], m['troca']) for m in movs(c)], [('entrega', None), ('entrega', None)])

    def test_05_exchange_uuid_referenced_by_new_delivery(self):
        c = new_colab(); deliver(c, [(CAM_M, 1), (LUVA, 3)])
        when = ts(); deliver(c, [(CAM_G, 2), (LUVA, 1)], when=when)
        linked = rows(f"""SELECT e.id,e.epi_id,e.quantidade,t.id AS tid,t.tipo::text AS ttipo,t.epi_id AS tepi,t.quantidade AS tq,
          t.colaborador_id=e.colaborador_id AS mesmo_colab,t.data_movimentacao=e.data_movimentacao AS mesma_op,
          t.usuario_responsavel=e.usuario_responsavel AS mesmo_autor,t.motivo
          FROM public.movimentacoes e JOIN public.movimentacoes t ON t.id=e.troca_de_movimentacao_id
          WHERE e.colaborador_id='{c}' ORDER BY e.epi_id""")
        self.assertEqual([(l['epi_id'], l['tepi'], l['tq'], l['ttipo']) for l in linked],
                         [(CAM_G, CAM_M, 1, 'troca'), (LUVA, LUVA, 1, 'troca')])  # LEAST(qtd nova, saldo)
        self.assertEqual(len({l['tid'] for l in linked}), 2)
        for l in linked:
            self.assertTrue(l['mesmo_colab'] and l['mesma_op'] and l['mesmo_autor'])
            self.assertEqual(l['motivo'], 'Substituição automática por nova entrega')
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes WHERE colaborador_id='{c}' AND tipo='troca' AND troca_de_movimentacao_id IS NOT NULL"), '0')
        self.assertEqual((posse(c, CAM_M), posse(c, CAM_G), posse(c, LUVA)), (0, 2, 3))

    def test_06_same_exchange_cannot_be_reused(self):
        c = new_colab(); deliver(c, [(LUVA, 1)]); deliver(c, [(LUVA, 1)])
        d, t = self.pair(c); before = (effects(), stock(LUVA))
        q = (f"INSERT INTO public.movimentacoes(tipo,epi_id,colaborador_id,quantidade,data_movimentacao,troca_de_movimentacao_id) "
             f"VALUES('entrega','{LUVA}','{c}',1,'{t['data_movimentacao']}','{t['id']}')")
        self.deny(c2.sql('BEGIN;' + q + ';COMMIT', check=False), '23514', 'já utilizado')
        self.assertEqual((effects(), stock(LUVA)), before)

    def test_07_cancel_linked_delivery_blocked_without_effects(self):
        c = new_colab(); deliver(c, [(CAM_M, 1)]); deliver(c, [(CAM_G, 1)])
        d, t = self.pair(c)
        before = (effects(), stock(CAM_M), stock(CAM_G), posse(c, CAM_M), posse(c, CAM_G))
        self.deny(transaction(c2.ADMIN, cancel(d['id']), check=False), '23514', 'exige conciliação')
        self.assertEqual((effects(), stock(CAM_M), stock(CAM_G), posse(c, CAM_M), posse(c, CAM_G)), before)
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes_cancelamentos WHERE movimentacao_id IN ('{d['id']}','{t['id']}')"), '0')

    def test_08_rectify_linked_delivery_keeps_link_stock_and_possession(self):
        c = new_colab(); other = new_colab(); deliver(c, [(CAM_M, 1)]); deliver(c, [(CAM_G, 1)])
        d, t = self.pair(c); sg, sm = stock(CAM_G), stock(CAM_M)
        for label, q in (('outro EPI', edit(d['id'], e=CAM_GG, qty=1)), ('outro colaborador', edit(d['id'], e=CAM_G, qty=1, dest=other))):
            with self.subTest(label=label):
                self.deny(transaction(c2.ADMIN, q, check=False), '23514', 'Vínculo de troca deve ser preservado')
        transaction(c2.TECH, edit(d['id'], e=CAM_G, qty=2), commit=True)
        b = child(d['id'])
        self.assertEqual(val(f"SELECT troca_de_movimentacao_id FROM public.movimentacoes WHERE id='{b}'"), t['id'])
        # Compensação: +1 (estorno) -2 (nova baixa); a troca não mexe no estoque do EPI anterior.
        self.assertEqual((stock(CAM_G), stock(CAM_M)), (sg - 1, sm))
        self.assertEqual((posse(c, CAM_G), posse(c, CAM_M), posse(other, CAM_G)), (2, 0, 0))
        self.assertEqual(val(f"""SELECT c.natureza||'|'||m.tipo||'|'||m.quantidade||'|'||m.eh_compensacao FROM public.movimentacoes_cancelamentos c
          JOIN public.movimentacoes m ON m.id=c.compensacao_mov_id WHERE c.movimentacao_id='{d['id']}'"""), 'com_estorno|ajuste_entrada|1|true')

    def test_09_rectification_chain_preserved(self):
        c = new_colab(); deliver(c, [(CAM_M, 1)]); deliver(c, [(CAM_G, 1)])
        d, t = self.pair(c)
        transaction(c2.TECH, edit(d['id'], e=CAM_G, qty=2), commit=True); b = child(d['id'])
        transaction(c2.ALMOX, edit(b, e=CAM_G, qty=1), commit=True); g = child(b)
        self.assertTrue(g)
        self.assertEqual(val(f"SELECT string_agg(id::text,',' ORDER BY data_movimentacao,id) FROM public.movimentacoes WHERE troca_de_movimentacao_id='{t['id']}'").count(','), 2)
        self.assertEqual(val(f"SELECT id FROM public.movimentacoes_vigentes WHERE troca_de_movimentacao_id='{t['id']}'"), g)
        self.assertEqual(val(f"SELECT retifica_movimentacao_id FROM public.movimentacoes WHERE id='{g}'"), b)
        self.assertEqual(val(f"SELECT retifica_movimentacao_id FROM public.movimentacoes WHERE id='{b}'"), d['id'])
        for parent in (d['id'], b):
            self.deny(transaction(c2.ADMIN, edit(parent, e=CAM_G), check=False), '23514')
        self.assertEqual((posse(c, CAM_G), posse(c, CAM_M)), (1, 0))

    def test_10_legacy_unlinked_exchanges_untouched(self):
        self.assertEqual(self.legacy_rows(), self.leg_rows)
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes WHERE id IN ('{self.leg_old}','{self.leg_pair}','{self.leg_troca}') AND troca_de_movimentacao_id IS NULL AND retifica_movimentacao_id IS NULL AND NOT eh_compensacao"), '3')
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes WHERE troca_de_movimentacao_id='{self.leg_troca}'"), '0')

    def test_11_current_delivery_of_legacy_collaborator_can_be_rectified_and_cancelled(self):
        c = self.leg
        # Entrega atual sem relação com o legado: retificação e cancelamento liberados.
        deliver(c, [(A, 2)]); d, _ = self.pair(c); s = stock(A)
        transaction(c2.TECH, edit(d['id'], e=A, qty=3), commit=True); b = child(d['id'])
        self.assertEqual((stock(A), posse(c, A)), (s - 1, 3))
        transaction(c2.ADMIN, cancel(b), commit=True)
        self.assertEqual((stock(A), posse(c, A)), (s + 2, 0))
        # Entrega atual do MESMO EPI das trocas legadas: troca nova nasce vinculada e é retificável.
        self.assertEqual(posse(c, LUVA), 1)
        deliver(c, [(LUVA, 1)]); d, t = self.pair(c)
        self.assertEqual((d['troca'], t['epi_id']), (t['id'], LUVA))
        transaction(c2.ALMOX, edit(d['id'], e=LUVA, qty=2), commit=True)
        self.assertEqual(val(f"SELECT troca_de_movimentacao_id FROM public.movimentacoes WHERE id='{child(d['id'])}'"), t['id'])
        self.assertEqual(posse(c, LUVA), 2)
        self.assertEqual(self.legacy_rows(), self.leg_rows)

    def test_12_ambiguous_operation_on_legacy_movement_blocked_specifically(self):
        before = (effects(), stock(LUVA))
        for label, m in (('entrega na mesma operação da troca sem vínculo', self.leg_pair),
                         ('entrega anterior do mesmo EPI', self.leg_old)):
            with self.subTest(label=label):
                self.deny(transaction(c2.ADMIN, cancel(m), check=False), 'P0002', self.leg_troca)
                self.deny(transaction(c2.ADMIN, edit(m, e=LUVA, qty=2), check=False), 'P0002', 'conciliação necessária')
        self.assertEqual((effects(), stock(LUVA)), before)
        self.assertEqual(self.legacy_rows(), self.leg_rows)
        # Massa legada do seed original continua bloqueada pelo mesmo motivo.
        self.deny(transaction(c2.ADMIN, cancel('e0000000-0000-0000-0000-000000000010'), check=False), 'P0002')

    def test_13_delivery_already_written_off_cannot_be_reversed(self):
        c = new_colab(); other = new_colab(); deliver(c, [(CAM_M, 1)]); first = movs(c)[0]['id']; deliver(c, [(CAM_G, 1)])
        before = (effects(), stock(CAM_M), posse(c, CAM_M))
        self.deny(transaction(c2.ADMIN, cancel(first), check=False), '23514', 'Posse desta entrega já baixada')
        self.deny(transaction(c2.ADMIN, edit(first, e=LUVA, qty=1), check=False), '23514', 'Posse desta entrega já baixada')
        self.deny(transaction(c2.ADMIN, edit(first, e=CAM_M, qty=1, dest=other), check=False), '23514', 'Posse desta entrega já baixada')
        self.assertEqual((effects(), stock(CAM_M), posse(c, CAM_M)), before)
        # Retificação que não deixa a posse negativa continua permitida (transação revertida).
        transaction(c2.ADMIN, edit(first, e=CAM_M, qty=2))

    def test_14_cancelled_delivery_is_not_possession(self):
        c = new_colab(); deliver(c, [(LUVA, 1)]); d, _ = self.pair(c)
        transaction(c2.ADMIN, cancel(d['id']), commit=True)
        self.assertEqual(posse(c, LUVA), 0)
        deliver(c, [(LUVA, 1)])
        self.assertEqual([m['tipo'] for m in movs(c) if m['tipo'] == 'troca'], [])
        d, t = self.pair(c)
        self.assertIsNone(d['troca']); self.assertEqual(posse(c, LUVA), 1)

    def test_15_failure_in_any_item_rolls_back_everything(self):
        c = new_colab(); deliver(c, [(CAM_M, 1)])
        before = (effects(), stock(CAM_G), stock(LUVA), posse(c, CAM_M))
        r = transaction(c2.ADMIN, multi(c, [(CAM_G, 1), (LUVA, 999999)]), commit=True, check=False)
        self.deny(r, 'P0001', 'Estoque insuficiente')
        self.assertEqual((effects(), stock(CAM_G), stock(LUVA), posse(c, CAM_M)), before)

    def test_16_contract_authorship_and_privileges_preserved(self):
        self.assertEqual(val(f"SELECT pg_get_function_identity_arguments('{MULTI}'::regprocedure)||'|'||pg_get_function_result('{MULTI}'::regprocedure)"),
                         'p_colaborador_id uuid, p_itens jsonb, p_observacao text, p_data_movimentacao timestamp with time zone, p_usuario uuid|integer')
        self.assertEqual(val(f"SELECT prosecdef||'|'||proconfig::text||'|'||proowner::regrole FROM pg_proc WHERE oid='{MULTI}'::regprocedure"), 'true|{search_path=public}|lovable')
        self.assertEqual(val(f"SELECT has_function_privilege('authenticated','{MULTI}','EXECUTE')||'|'||has_function_privilege('anon','{MULTI}','EXECUTE')||'|'||has_function_privilege('authenticated','{c2.ATOMIC}','EXECUTE')"), 'true|false|false')
        for fn in ('public.ach02_item_base(text,text)', 'public.ach02_saldo_posse(uuid,uuid)'):
            for role in ('anon', 'authenticated', 'service_role'):
                self.assertEqual(val(f"SELECT has_function_privilege('{role}','{fn}','EXECUTE')"), 'f', (role, fn))
        c = new_colab()
        for uid in (None, c2.NO_ROLE, c2.LIDER, c2.UNKNOWN):
            with self.subTest(uid=uid):
                self.deny(transaction(uid, multi(c, [(A, 1)]), check=False), '42501')
        self.deny(transaction(c2.ADMIN, multi(c, [(A, 1)]), role='anon', check=False), '42501')
        for uid in (c2.ADMIN, c2.TECH, c2.ALMOX):
            deliver(c, [(A, 1)], uid=uid)
        # Autoria da troca e da entrega = sessão; p_usuario (NULL) é ignorado.
        self.assertEqual({m['usuario_responsavel'] for m in movs(c)}, {c2.ADMIN, c2.TECH, c2.ALMOX})
        self.assertEqual(posse(c, A), 1)


class E2Concurrency(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixtures(); cls.log_start = log_counts()

    def setUp(self):
        self.sessions = []

    def tearDown(self):
        for s in self.sessions:
            s.close()

    def s(self, name):
        s = Session('e1_' + name); self.sessions.append(s); return s

    def record(self, scenario, blocks, sqlstates, result):
        evidence({'cenario': scenario, 'bloqueio': blocks, 'sqlstates': sqlstates, 'resultado': result})

    def pair_then_commit(self, a, b, first, second, uid_a=c2.ADMIN, uid_b=c2.ADMIN, b_end='COMMIT'):
        """a executa e mantém a transação; b fica comprovadamente bloqueado por a; a confirma; b conclui."""
        a.begin_as(uid_a); oa = a.run(first)
        self.assertIsNone(sqlstate(oa), oa)
        b.begin_as(uid_b); k = b.send(second)
        block = wait_blocked(b, a)
        oa += a.run('COMMIT'); ob = b.wait(k)
        ob_end = b.run(b_end if sqlstate(ob) is None else 'ROLLBACK')
        self.assertNotIn('40P01', oa + ob + ob_end); self.assertNotIn('57014', oa + ob + ob_end)
        return block, oa, ob

    def test_c01_inverted_lists_with_forced_interleaving(self):
        before = [stock(e) for e in (A, B, X, Y)]; n = int(val("SELECT count(*) FROM public.movimentacoes"))
        r = inverted_with_blocker([self.s('c01_bloq'), self.s('c01_t1'), self.s('c01_t2')], fixed=True, commit=True)
        self.assertEqual(r['sqlstates'], {'t1': None, 't2': None})
        self.assertEqual([stock(e) for e in (A, B, X, Y)], [before[0] - 2, before[1] - 2, before[2] - 1, before[3] - 1])
        self.assertEqual(int(val("SELECT count(*) FROM public.movimentacoes")), n + 6)
        r.update(cenario='DEPOIS da correção: listas invertidas [A,X,B] x [B,Y,A] com intercalação forçada',
                 resultado='sem deadlock; T2 esperou T1 no primeiro EPI da ordem canônica; 6 entregas; estoque exato')
        evidence(r)

    def test_c02_inverted_lists_simultaneous_rounds(self):
        c1, c2_ = new_colab(), new_colab(); before = (stock(A), stock(B)); rounds = 25; errors = []
        for i in range(rounds):
            barrier = threading.Barrier(2)

            def go(args):
                colab, items = args; q = multi(colab, items); barrier.wait()
                return transaction(c2.ADMIN, q, commit=True, check=False)
            with concurrent.futures.ThreadPoolExecutor(2) as pool:
                for r in pool.map(go, [(c1, [(A, 1), (B, 1)]), (c2_, [(B, 1), (A, 1)])]):
                    if r.returncode:
                        errors.append(r.stderr.strip())
        self.assertEqual(errors, [])
        self.assertEqual((stock(A), stock(B)), (before[0] - 2 * rounds, before[1] - 2 * rounds))
        self.assertEqual([posse(c, e) for c in (c1, c2_) for e in (A, B)], [1, 1, 1, 1])
        self.record('listas invertidas [A,B] x [B,A] disparadas juntas', None, {'erros': errors}, f'{rounds} rodadas, 100 entregas, 0 deadlock, posse final 1 por EPI')

    def test_c03_same_collaborator_simultaneous(self):
        c = new_colab(); deliver(c, [(LUVA, 1)]); s = stock(LUVA)
        block, oa, ob = self.pair_then_commit(self.s('c03_a'), self.s('c03_b'), multi(c, [(LUVA, 1)]), multi(c, [(LUVA, 1)]), uid_b=c2.TECH)
        self.assertIsNone(sqlstate(ob), ob)
        m = movs(c)
        trocas = [x for x in m if x['tipo'] == 'troca']; entregas = [x for x in m if x['tipo'] == 'entrega']
        self.assertEqual((len(trocas), len(entregas)), (2, 3))
        self.assertEqual(sorted(x['troca'] for x in entregas if x['troca']), sorted(x['id'] for x in trocas))
        self.assertEqual((posse(c, LUVA), stock(LUVA)), (1, s - 2))  # sem baixa duplicada nem posse duplicada
        self.record('mesmo colaborador, duas entregas simultâneas', block, {'a': sqlstate(oa), 'b': sqlstate(ob)},
                    'segunda esperou o lock do colaborador; cada troca baixou uma posse distinta; posse final 1')

    def test_c04_different_collaborators_same_epi(self):
        c1, c2_ = new_colab(), new_colab(); s = stock(Z)
        block, oa, ob = self.pair_then_commit(self.s('c04_a'), self.s('c04_b'), multi(c1, [(Z, 1)]), multi(c2_, [(Z, 2)]), uid_b=c2.ALMOX)
        self.assertIsNone(sqlstate(ob), ob)
        self.assertEqual((stock(Z), posse(c1, Z), posse(c2_, Z)), (s - 3, 1, 2))
        self.record('colaboradores diferentes, mesmo EPI', block, {'a': sqlstate(oa), 'b': sqlstate(ob)}, 'serializado no lock do EPI; estoque -3')

    def test_c05_last_unit_dispute(self):
        e = str(uuid.uuid4())
        c2.sql(f"INSERT INTO public.epis(id,nome,categoria) VALUES('{e}','Etapa1 Último {e[:8]}','E1 Último')")
        transaction(c2.ADMIN, c2.entry(qty='1', epi=e), commit=True)
        c1, c2_ = new_colab(), new_colab()
        block, oa, ob = self.pair_then_commit(self.s('c05_a'), self.s('c05_b'), multi(c1, [(e, 1)]), multi(c2_, [(e, 1)]))
        self.assertEqual(sqlstate(ob), 'P0001', ob); self.assertIn('Estoque insuficiente', ob)
        self.assertEqual((stock(e), posse(c1, e), posse(c2_, e)), (0, 1, 0))
        # Dez disputas simultâneas pela única unidade de outro EPI: exatamente uma vence.
        e2 = str(uuid.uuid4())
        c2.sql(f"INSERT INTO public.epis(id,nome,categoria) VALUES('{e2}','Etapa1 Último {e2[:8]}','E1 Último')")
        transaction(c2.ADMIN, c2.entry(qty='1', epi=e2), commit=True)
        colabs = [new_colab() for _ in range(10)]; barrier = threading.Barrier(10)

        def go(colab):
            q = multi(colab, [(e2, 1)]); barrier.wait()
            return transaction(c2.ADMIN, q, commit=True, check=False)
        with concurrent.futures.ThreadPoolExecutor(10) as pool:
            res = list(pool.map(go, colabs))
        ok = [r for r in res if r.returncode == 0]; bad = [r for r in res if r.returncode]
        self.assertEqual((len(ok), len(bad)), (1, 9))
        for r in bad:
            self.assertIn('Estoque insuficiente', r.stderr); self.assertNotIn('40P01', r.stderr)
        self.assertEqual((stock(e2), sum(posse(c, e2) for c in colabs)), (0, 1))
        self.record('disputa pelo último item', block, {'a': sqlstate(oa), 'b': sqlstate(ob)}, 'um vencedor; perdedores com P0001; estoque 0, nunca negativo (2 e 10 sessões)')

    def test_c06_multiple_delivery_vs_edit(self):
        # (a) edição primeiro: a entrega múltipla espera e enxerga a posse já retificada.
        c = new_colab(); deliver(c, [(CAM_M, 1)]); d = movs(c)[0]['id']; sm, sg = stock(CAM_M), stock(CAM_G)
        block, oa, ob = self.pair_then_commit(self.s('c06_edit'), self.s('c06_multi'), edit(d, e=CAM_M, qty=2), multi(c, [(CAM_G, 1)]), uid_b=c2.ALMOX)
        self.assertIsNone(sqlstate(ob), ob)
        self.assertEqual((posse(c, CAM_M), posse(c, CAM_G), stock(CAM_M), stock(CAM_G)), (1, 1, sm - 1, sg - 1))
        self.record('6a edição x entrega múltipla (edição primeiro)', block, {'edit': sqlstate(oa), 'multi': sqlstate(ob)}, 'entrega esperou o lock do colaborador; troca de 1 sobre a posse retificada de 2')
        # (b) entrega múltipla primeiro: a edição tardia de entrega já baixada é rejeitada sem efeito.
        c = new_colab(); deliver(c, [(CAM_M, 1)]); d = movs(c)[0]['id']; sm, sl = stock(CAM_M), stock(LUVA)
        block, oa, ob = self.pair_then_commit(self.s('c06_multi2'), self.s('c06_edit2'), multi(c, [(CAM_G, 1)]), edit(d, e=LUVA, qty=1))
        self.assertEqual(sqlstate(ob), '23514', ob)
        self.assertEqual((posse(c, CAM_M), posse(c, CAM_G), posse(c, LUVA), stock(CAM_M), stock(LUVA)), (0, 1, 0, sm, sl))
        self.assertEqual(child(d), '')
        self.record('6b entrega múltipla x edição (entrega primeiro)', block, {'multi': sqlstate(oa), 'edit': sqlstate(ob)}, 'edição tardia rejeitada 23514; posse e estoque preservados')

    def test_c07_multiple_delivery_vs_cancel(self):
        # (a) cancelamento primeiro: a entrega seguinte não baixa uma posse cancelada.
        c = new_colab(); deliver(c, [(CAM_M, 1)]); d = movs(c)[0]['id']; sm, sg = stock(CAM_M), stock(CAM_G)
        block, oa, ob = self.pair_then_commit(self.s('c07_cancel'), self.s('c07_multi'), cancel(d), multi(c, [(CAM_G, 1)]), uid_b=c2.TECH)
        self.assertIsNone(sqlstate(ob), ob)
        m = movs(c)
        self.assertEqual([x['tipo'] for x in m if x['tipo'] == 'troca'], [])
        self.assertIsNone([x for x in m if x['tipo'] == 'entrega' and x['vigente']][-1]['troca'])
        self.assertEqual((posse(c, CAM_M), posse(c, CAM_G), stock(CAM_M), stock(CAM_G)), (0, 1, sm + 1, sg - 1))
        self.record('7a cancelamento x entrega múltipla (cancelamento primeiro)', block, {'cancel': sqlstate(oa), 'multi': sqlstate(ob)}, 'sem troca sobre posse cancelada; estoque devolvido uma única vez')
        # (b) entrega múltipla primeiro: cancelamento tardio de entrega já baixada é rejeitado.
        c = new_colab(); deliver(c, [(CAM_M, 1)]); d = movs(c)[0]['id']; sm = stock(CAM_M)
        block, oa, ob = self.pair_then_commit(self.s('c07_multi2'), self.s('c07_cancel2'), multi(c, [(CAM_G, 1)]), cancel(d))
        self.assertEqual(sqlstate(ob), '23514', ob)
        self.assertEqual((posse(c, CAM_M), posse(c, CAM_G), stock(CAM_M)), (0, 1, sm))
        self.assertEqual(val(f"SELECT count(*) FROM public.movimentacoes_cancelamentos WHERE movimentacao_id='{d}'"), '0')
        self.record('7b entrega múltipla x cancelamento (entrega primeiro)', block, {'multi': sqlstate(oa), 'cancel': sqlstate(ob)}, 'cancelamento tardio rejeitado 23514; sem estorno indevido')

    def test_c08_delivery_vs_inventory_finalization(self):
        c = new_colab()
        sa, sb = stock(A), stock(B); inv = new_inv([(A, sa, sa + 5), (B, sb, sb + 3)])
        block, oa, ob = self.pair_then_commit(self.s('c08_fin'), self.s('c08_multi'), 'SELECT ' + FIN.format(inv, c2.ADMIN), multi(c, [(B, 1), (A, 1)]), uid_b=c2.ALMOX)
        self.assertIsNone(sqlstate(ob), ob)
        self.assertEqual((stock(A), stock(B)), (sa + 5 - 1, sb + 3 - 1))
        self.record('8a finalização de inventário x entrega [B,A] (finalização primeiro)', block, {'fin': sqlstate(oa), 'multi': sqlstate(ob)}, 'entrega esperou os EPIs do inventário; ajuste e baixa aplicados uma vez')
        sa, sb = stock(A), stock(B); inv = new_inv([(B, sb, sb + 2), (A, sa, sa - 4)])
        block, oa, ob = self.pair_then_commit(self.s('c08_multi2'), self.s('c08_fin2'), multi(c, [(B, 1), (A, 1)]), 'SELECT ' + FIN.format(inv, c2.TECH), uid_b=c2.TECH)
        self.assertIsNone(sqlstate(ob), ob)
        self.assertEqual((stock(A), stock(B)), (sa - 1 - 4, sb - 1 + 2))
        self.assertEqual(val(f"SELECT status FROM public.inventarios WHERE id='{inv}'"), 'finalizado')
        self.record('8b entrega [B,A] x finalização de inventário (entrega primeiro)', block, {'multi': sqlstate(oa), 'fin': sqlstate(ob)}, 'finalização esperou; estoque = base - entrega + ajuste')

    def test_c09_legacy_atomic_path_inverted_pairs(self):
        c1, c2_ = new_colab(), new_colab()
        deliver(c1, [(A, 30), (B, 30)]); deliver(c2_, [(A, 30), (B, 30)])
        before = (stock(A), stock(B)); rounds = 20; errors = []

        def atomic(colab, new, old):
            return (f"SELECT public.registrar_entrega_atomica('{colab}','{new}',1,'Etapa1 atômica','{ts()}','{c2.ADMIN}',"
                    f"'avariado','{old}',1,'Etapa1','Etapa1')")
        for i in range(rounds):
            barrier = threading.Barrier(2)

            def go(q):
                # Caminho sem EXECUTE para authenticated/anon/service_role neste estágio:
                # exercitado como proprietário local, único chamador possível.
                barrier.wait(); return c2.sql(f'BEGIN; {q}; COMMIT', check=False)
            with concurrent.futures.ThreadPoolExecutor(2) as pool:
                for r in pool.map(go, [atomic(c1, A, B), atomic(c2_, B, A)]):
                    if r.returncode:
                        errors.append(r.stderr.strip())
        self.assertEqual(errors, [])
        self.assertEqual((stock(A), stock(B)), (before[0] - rounds, before[1] - rounds))
        acl = val(f"SELECT string_agg(r||'='||has_function_privilege(r,'{c2.ATOMIC}','EXECUTE'),',') FROM unnest(ARRAY['anon','authenticated','service_role']) r")
        self.record('caminho legado registrar_entrega_atomica com pares invertidos (como proprietário local)', None, {'erros': errors, 'execute': acl}, f'{rounds} rodadas sem deadlock; estoque exato')

    def test_c10_fifty_sessions_random_orders(self):
        rng = random.Random(20261202); pool5 = [A, B, X, Y, Z]
        colabs = [new_colab() for _ in range(10)]
        plan = [(colabs[i % 10], rng.sample(pool5, rng.randint(2, 5))) for i in range(50)]
        before = {e: stock(e) for e in pool5}
        sessions = [self.s(f'c10_{i}') for i in range(50)]
        self.assertEqual(len({s.pid for s in sessions}), 50)
        for s in sessions:
            s.begin_as(c2.ADMIN)
        pending = [(s, s.send(multi(colab, [(e, 1) for e in items]))) for s, (colab, items) in zip(sessions, plan)]

        def finish(pair):
            s, k = pair; out = s.wait(k, timeout=120); out += s.run('COMMIT'); return s.pid, out
        with concurrent.futures.ThreadPoolExecutor(50) as pool:
            results = list(pool.map(finish, pending))
        for pid, out in results:
            self.assertIsNone(sqlstate(out), f'{pid}: {out}')
        for e in pool5:
            self.assertEqual(stock(e), before[e] - sum(1 for _, items in plan if e in items))
        delivered = {(c, e) for c, items in plan for e in items}
        for c in colabs:
            for e in pool5:
                self.assertEqual(posse(c, e), 1 if (c, e) in delivered else 0, (c, e))
        self.assertEqual(invariants(), ('0', '0', '0'))
        evidence({'cenario': '50 sessões reais, 10 colaboradores, listas de 2 a 5 EPIs em ordem aleatória',
                  'pids': [s.pid for s in sessions], 'commits': 50, 'sqlstates': [],
                  'entregas': sum(len(i) for _, i in plan), 'estoque_antes': before, 'estoque_depois': {e: stock(e) for e in pool5},
                  'resultado': 'sem deadlock; estoque exato; posse 1 por EPI entregue; toda troca com uma única entrega vigente'})

    def test_z1_global_invariants(self):
        self.assertEqual(invariants(), ('0', '0', '0'))

    def test_z2_server_log_has_no_new_deadlock_or_timeout(self):
        end = log_counts()
        evidence({'resumo_log_servidor': {'inicio_da_suite': self.log_start, 'fim_da_suite': end}})
        self.assertEqual(end, self.log_start)


if __name__ == '__main__':
    identity = val("SELECT current_database(),current_setting('data_directory'),current_setting('port'),current_setting('unix_socket_directories'),current_setting('listen_addresses'),inet_server_addr() IS NULL")
    if identity != 'epi_c2_staging|/tmp/epi-c2-pg/data|55433|/tmp/epi-c2-pg||t':
        raise SystemExit('ETAPA1: destino fora da lista de permissões')
    if sys.argv[1:] == ['--deadlock-before']:
        EVIDENCE.write_text(''); deadlock_before()
    else:
        unittest.main(verbosity=2)
