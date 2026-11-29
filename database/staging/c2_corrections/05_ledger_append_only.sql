-- ACH-02L: EXCLUSIVAMENTE pelo runner PostgreSQL local descartável.
-- Não é uma migration Cloud. Nenhum backfill/vínculo histórico é inferido.
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'epi_c2_staging'
     OR current_setting('port') <> '55433'
     OR current_setting('data_directory') <> '/tmp/epi-c2-pg/data'
     OR inet_server_addr() IS NOT NULL
     OR current_setting('unix_socket_directories') <> '/tmp/epi-c2-pg'
     OR current_setting('listen_addresses') <> '' THEN
    RAISE EXCEPTION 'ACH-02L: conexão fora da lista de permissões local';
  END IF;
  -- O bootstrap local usa lovable, não um proprietário postgres presumido.
  -- Não conceder poderes às roles REST para viabilizar SECURITY DEFINER.
  IF current_user <> 'lovable' OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper
  ) THEN
    RAISE EXCEPTION 'ACH-02L: proprietário local inesperado' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname IN
      ('anon','authenticated','service_role') AND
      (rolsuper OR pg_catalog.pg_has_role(oid, 'lovable', 'MEMBER'))) THEN
    RAISE EXCEPTION 'ACH-02L: role REST pode assumir o proprietário' USING ERRCODE = '42501';
  END IF;
END $$;

DO $$
BEGIN
  IF pg_catalog.to_regtype('public.natureza_cancelamento') IS NULL THEN
    CREATE TYPE public.natureza_cancelamento AS ENUM ('com_estorno', 'anulacao_neutra');
  END IF;
  IF ARRAY(SELECT e.enumlabel::text FROM pg_catalog.pg_enum e
       WHERE e.enumtypid = 'public.natureza_cancelamento'::regtype ORDER BY e.enumsortorder)
       IS DISTINCT FROM ARRAY['com_estorno','anulacao_neutra']::text[] THEN
    RAISE EXCEPTION 'ACH-02L: enum divergente' USING ERRCODE = '23514';
  END IF;
END $$;

ALTER TABLE public.movimentacoes ADD COLUMN IF NOT EXISTS retifica_movimentacao_id uuid;
ALTER TABLE public.movimentacoes ADD COLUMN IF NOT EXISTS eh_compensacao boolean NOT NULL DEFAULT false;
ALTER TABLE public.movimentacoes ADD COLUMN IF NOT EXISTS troca_de_movimentacao_id uuid;

CREATE TABLE IF NOT EXISTS public.movimentacoes_cancelamentos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  movimentacao_id uuid NOT NULL UNIQUE REFERENCES public.movimentacoes(id) ON DELETE RESTRICT,
  natureza public.natureza_cancelamento NOT NULL,
  compensacao_mov_id uuid UNIQUE REFERENCES public.movimentacoes(id) ON DELETE RESTRICT,
  motivo text NOT NULL,
  cancelado_por uuid NOT NULL,
  cancelado_em timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_mov_canc_natureza_compensacao CHECK (
    (natureza = 'com_estorno'::public.natureza_cancelamento AND compensacao_mov_id IS NOT NULL)
    OR (natureza = 'anulacao_neutra'::public.natureza_cancelamento AND compensacao_mov_id IS NULL)),
  CONSTRAINT chk_mov_canc_motivo_preenchido CHECK (length(trim(motivo)) > 0),
  CONSTRAINT chk_mov_canc_distintos CHECK (movimentacao_id <> compensacao_mov_id)
);
GRANT SELECT ON public.movimentacoes_cancelamentos TO authenticated, service_role;
ALTER TABLE public.movimentacoes_cancelamentos ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid =
      'public.movimentacoes_cancelamentos'::regclass AND polname = 'ach02_cancelamentos_leitura') THEN
    CREATE POLICY ach02_cancelamentos_leitura ON public.movimentacoes_cancelamentos
      FOR SELECT TO authenticated USING (
        app_auth.has_role(auth.uid(),'admin') OR app_auth.has_role(auth.uid(),'tecnico')
        OR app_auth.has_role(auth.uid(),'almoxarife') OR app_auth.has_role(auth.uid(),'lider'));
  END IF;
END $$;

-- Referência temporária compilada pelo mesmo motor: valida defaults, tipos,
-- nulabilidade e PK/UNIQUE/CHECK. FKs são inspecionadas separadamente: o motor
-- não permite FK de tabela temporária para tabela permanente.
CREATE TEMP TABLE ach02_expected_cancelamentos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  movimentacao_id uuid NOT NULL UNIQUE,
  natureza public.natureza_cancelamento NOT NULL,
  compensacao_mov_id uuid UNIQUE,
  motivo text NOT NULL,
  cancelado_por uuid NOT NULL,
  cancelado_em timestamptz NOT NULL DEFAULT now(),
  CHECK ((natureza = 'com_estorno'::public.natureza_cancelamento AND compensacao_mov_id IS NOT NULL)
    OR (natureza = 'anulacao_neutra'::public.natureza_cancelamento AND compensacao_mov_id IS NULL)),
  CHECK (length(trim(motivo)) > 0),
  CHECK (movimentacao_id <> compensacao_mov_id)
) ON COMMIT DROP;
DO $$
DECLARE actual jsonb; expected jsonb; rel oid; fk record; cols text[]; targets text[]; seen text[] := ARRAY[]::text[];
BEGIN
  FOR rel IN SELECT unnest(ARRAY['public.movimentacoes_cancelamentos'::regclass::oid,
                                'pg_temp.ach02_expected_cancelamentos'::regclass::oid]) LOOP
    SELECT jsonb_agg(jsonb_build_array(a.attname::text, a.atttypid, a.attnotnull,
      pg_catalog.pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum) INTO actual
    FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d
      ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid=rel AND a.attnum>0 AND NOT a.attisdropped;
    IF expected IS NULL THEN expected := actual;
    ELSIF actual IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'ACH-02L: colunas/defaults de cancelamentos divergentes' USING ERRCODE='23514';
    END IF;
  END LOOP;
  expected := NULL;
  FOR rel IN SELECT unnest(ARRAY['public.movimentacoes_cancelamentos'::regclass::oid,
                                'pg_temp.ach02_expected_cancelamentos'::regclass::oid]) LOOP
    SELECT jsonb_agg(jsonb_build_array(con.contype, con.convalidated, con.condeferrable,
      con.condeferred, pg_catalog.pg_get_constraintdef(con.oid),
      ARRAY(SELECT a.attname::text FROM unnest(con.conkey) AS src(attnum)
        JOIN pg_catalog.pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=src.attnum
          AND NOT a.attisdropped),
      ARRAY(SELECT a.attname::text FROM unnest(con.confkey) AS dst(attnum)
        JOIN pg_catalog.pg_attribute a ON a.attrelid=con.confrelid AND a.attnum=dst.attnum
          AND NOT a.attisdropped)) ORDER BY con.contype, pg_catalog.pg_get_constraintdef(con.oid))
      -- Constraint triggers geram contype='t' após a primeira aplicação;
      -- são validados pelo bloco de triggers, não como PK/UNIQUE/CHECK.
      INTO actual FROM pg_catalog.pg_constraint con WHERE con.conrelid=rel AND con.contype NOT IN ('f','t');
    IF expected IS NULL THEN expected := actual;
    ELSIF actual IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'ACH-02L: PK/UNIQUE/CHECK de cancelamentos divergentes' USING ERRCODE='23514';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_catalog.pg_constraint con
      WHERE con.conrelid='public.movimentacoes_cancelamentos'::regclass AND con.contype='f') <> 2 THEN
    RAISE EXCEPTION 'ACH-02L: esperado exatamente duas FKs' USING ERRCODE='23514';
  END IF;
  FOR fk IN SELECT * FROM pg_catalog.pg_constraint c
    WHERE c.conrelid='public.movimentacoes_cancelamentos'::regclass AND c.contype='f' LOOP
    cols := ARRAY(SELECT a.attname::text FROM unnest(fk.conkey) AS src(attnum)
      JOIN pg_catalog.pg_attribute a ON a.attrelid=fk.conrelid AND a.attnum=src.attnum AND NOT a.attisdropped);
    targets := ARRAY(SELECT a.attname::text FROM unnest(fk.confkey) AS dst(attnum)
      JOIN pg_catalog.pg_attribute a ON a.attrelid=fk.confrelid AND a.attnum=dst.attnum AND NOT a.attisdropped);
    IF fk.confrelid<>'public.movimentacoes'::regclass OR fk.confdeltype<>'r' OR fk.confupdtype<>'a'
      OR NOT fk.convalidated OR fk.condeferrable OR cardinality(fk.conkey)<>1 OR cardinality(fk.confkey)<>1
      OR targets IS DISTINCT FROM ARRAY['id']::text[]
      OR NOT (cols=ARRAY['movimentacao_id']::text[] OR cols=ARRAY['compensacao_mov_id']::text[])
      OR cols[1]=ANY(seen) THEN
      RAISE EXCEPTION 'ACH-02L: FK de cancelamentos divergente' USING ERRCODE='23514';
    END IF;
    seen := seen || cols;
  END LOOP;
END $$;

DO $$
DECLARE col text; a record; con record; keys text[]; target text[]; n integer;
BEGIN
  FOREACH col IN ARRAY ARRAY['retifica_movimentacao_id','troca_de_movimentacao_id','eh_compensacao'] LOOP
    SELECT at.*, pg_catalog.pg_get_expr(d.adbin,d.adrelid) AS def INTO a
    FROM pg_catalog.pg_attribute at LEFT JOIN pg_catalog.pg_attrdef d
      ON d.adrelid=at.attrelid AND d.adnum=at.attnum
    WHERE at.attrelid='public.movimentacoes'::regclass AND at.attname=col AND NOT at.attisdropped;
    IF NOT FOUND OR (col='eh_compensacao' AND
        (a.atttypid <> 'boolean'::regtype OR NOT a.attnotnull OR a.def IS DISTINCT FROM 'false'))
      OR (col<>'eh_compensacao' AND (a.atttypid <> 'uuid'::regtype OR a.attnotnull OR a.def IS NOT NULL)) THEN
      RAISE EXCEPTION 'ACH-02L: coluna estrutural divergente: %',col USING ERRCODE='23514';
    END IF;
    IF col='eh_compensacao' THEN CONTINUE; END IF;
    n := 0;
    FOR con IN SELECT * FROM pg_catalog.pg_constraint c
      WHERE c.conrelid='public.movimentacoes'::regclass AND c.contype='f' AND a.attnum=ANY(c.conkey) LOOP
      keys := ARRAY(SELECT at.attname::text FROM unnest(con.conkey) AS src(attnum)
        JOIN pg_catalog.pg_attribute at ON at.attrelid=con.conrelid AND at.attnum=src.attnum AND NOT at.attisdropped);
      target := ARRAY(SELECT at.attname::text FROM unnest(con.confkey) AS dst(attnum)
        JOIN pg_catalog.pg_attribute at ON at.attrelid=con.confrelid AND at.attnum=dst.attnum AND NOT at.attisdropped);
      IF keys IS DISTINCT FROM ARRAY[col]::text[] OR target IS DISTINCT FROM ARRAY['id']::text[]
        OR con.confrelid<>'public.movimentacoes'::regclass OR con.confdeltype<>'r'
        OR con.confupdtype<>'a' OR NOT con.convalidated OR con.condeferrable THEN
        RAISE EXCEPTION 'ACH-02L: FK estrutural divergente: %',col USING ERRCODE='23514';
      END IF;
      n := n+1;
    END LOOP;
    IF n=0 THEN
      EXECUTE format('ALTER TABLE public.movimentacoes ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES public.movimentacoes(id) ON DELETE RESTRICT',
        'ach02_fk_'||col,col);
    ELSIF n<>1 THEN RAISE EXCEPTION 'ACH-02L: FK duplicada' USING ERRCODE='23514'; END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid='public.movimentacoes'::regclass
    AND attname='usuario_responsavel' AND atttypid='uuid'::regtype AND NOT attisdropped) THEN
    RAISE EXCEPTION 'ACH-02L: autoria real ausente' USING ERRCODE='23514';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_movimentacoes_retifica_id ON public.movimentacoes(retifica_movimentacao_id)
  WHERE retifica_movimentacao_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_movimentacoes_troca_id ON public.movimentacoes(troca_de_movimentacao_id)
  WHERE troca_de_movimentacao_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_movimentacoes_compensacao ON public.movimentacoes(eh_compensacao)
  WHERE eh_compensacao IS TRUE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_mov_canc_mov_id ON public.movimentacoes_cancelamentos(movimentacao_id);
DO $$
DECLARE spec record; i record;
BEGIN
  FOR spec IN SELECT * FROM (VALUES
    ('idx_movimentacoes_retifica_id','movimentacoes','retifica_movimentacao_id',true,'(retifica_movimentacao_id IS NOT NULL)'),
    ('idx_movimentacoes_troca_id','movimentacoes','troca_de_movimentacao_id',false,'(troca_de_movimentacao_id IS NOT NULL)'),
    ('idx_movimentacoes_compensacao','movimentacoes','eh_compensacao',false,'(eh_compensacao IS TRUE)'),
    ('idx_mov_canc_mov_id','movimentacoes_cancelamentos','movimentacao_id',true,NULL)
  ) AS s(name,tbl,col,uniq,pred) LOOP
    SELECT x.*, am.amname, pg_catalog.pg_get_expr(x.indpred,x.indrelid) AS pred,
      ARRAY(SELECT a.attname::text FROM unnest(x.indkey::smallint[]) AS k(attnum)
        JOIN pg_catalog.pg_attribute a ON a.attrelid=x.indrelid AND a.attnum=k.attnum AND NOT a.attisdropped) AS cols
    INTO i FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class idx ON idx.oid=x.indexrelid
      JOIN pg_catalog.pg_am am ON am.oid=idx.relam
    WHERE idx.oid=pg_catalog.to_regclass('public.'||spec.name);
    IF NOT FOUND OR i.indrelid<>pg_catalog.to_regclass('public.'||spec.tbl)
      OR i.amname<>'btree' OR i.indisunique IS DISTINCT FROM spec.uniq
      OR NOT i.indisvalid OR NOT i.indisready OR i.indnkeyatts<>1 OR i.indnatts<>1
      OR i.cols IS DISTINCT FROM ARRAY[spec.col]::text[] OR i.pred IS DISTINCT FROM spec.pred THEN
      RAISE EXCEPTION 'ACH-02L: índice divergente: %',spec.name USING ERRCODE='23514';
    END IF;
  END LOOP;
END $$;

-- Sentinelas não dependem de RLS ou dos grants do chamador.
CREATE OR REPLACE FUNCTION public.ach02_bloquear_mutacao() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'ACH-02L: histórico append-only; use cancelamento/retificação' USING ERRCODE='55000';
END $$;

-- Matriz simétrica: quatro efeitos físicos e cinco anulações neutras.
-- O tipo legado de retorno normal não ganha um caminho novo de escrita/cancelamento.
CREATE OR REPLACE FUNCTION public.ach02_tipo_estorno(p_tipo public.movimentacao_tipo) RETURNS public.movimentacao_tipo
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE p_tipo::text WHEN 'entrega' THEN 'ajuste_entrada'
    WHEN 'entrada_estoque' THEN 'ajuste_saida' WHEN 'ajuste_entrada' THEN 'ajuste_saida'
    WHEN 'ajuste_saida' THEN 'ajuste_entrada' ELSE NULL END::public.movimentacao_tipo
$$;

-- Validação imediata de estrutura de novos eventos, sem mutar registros antigos.
CREATE OR REPLACE FUNCTION public.ach02_validar_evento() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE parent public.movimentacoes%ROWTYPE; troca public.movimentacoes%ROWTYPE;
BEGIN
  IF NEW.eh_compensacao AND (NEW.retifica_movimentacao_id IS NOT NULL OR NEW.troca_de_movimentacao_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Compensação não pode ser retificação/troca' USING ERRCODE='23514';
  END IF;
  IF NEW.retifica_movimentacao_id IS NOT NULL THEN
    SELECT * INTO parent FROM public.movimentacoes WHERE id=NEW.retifica_movimentacao_id;
    IF NOT FOUND OR parent.eh_compensacao OR parent.tipo<>'entrega' OR NEW.tipo<>'entrega'
      OR NEW.id=parent.id OR NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos
        WHERE movimentacao_id=parent.id AND natureza='com_estorno')
      OR EXISTS (SELECT 1 FROM public.movimentacoes WHERE retifica_movimentacao_id=parent.id)
      OR NEW.troca_de_movimentacao_id IS DISTINCT FROM parent.troca_de_movimentacao_id THEN
      RAISE EXCEPTION 'Linhagem de retificação inválida' USING ERRCODE='23514';
    END IF;
    IF parent.troca_de_movimentacao_id IS NOT NULL AND
      (NEW.epi_id IS DISTINCT FROM parent.epi_id OR NEW.colaborador_id IS DISTINCT FROM parent.colaborador_id) THEN
      RAISE EXCEPTION 'Retificação não pode alterar o vínculo de troca' USING ERRCODE='23514';
    END IF;
    IF NEW.colaborador_id IS DISTINCT FROM parent.colaborador_id AND NOT EXISTS
      (SELECT 1 FROM public.colaboradores WHERE id=NEW.colaborador_id AND status='ativo') THEN
      RAISE EXCEPTION 'Destinatário deve estar ativo' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.troca_de_movimentacao_id IS NOT NULL THEN
    SELECT * INTO troca FROM public.movimentacoes WHERE id=NEW.troca_de_movimentacao_id;
    IF NOT FOUND OR troca.tipo<>'troca' OR troca.eh_compensacao OR NEW.tipo<>'entrega'
      OR troca.colaborador_id IS DISTINCT FROM NEW.colaborador_id OR troca.epi_id IS DISTINCT FROM NEW.epi_id
      OR EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos WHERE movimentacao_id=troca.id)
      OR EXISTS (SELECT 1 FROM public.movimentacoes m WHERE m.troca_de_movimentacao_id=troca.id
        AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos c WHERE c.movimentacao_id=m.id)) THEN
      RAISE EXCEPTION 'Vínculo de troca inválido ou já utilizado' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.ach02_validar_cancelamento() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE orig public.movimentacoes%ROWTYPE; comp public.movimentacoes%ROWTYPE; tipo public.movimentacao_tipo;
BEGIN
  SELECT * INTO orig FROM public.movimentacoes WHERE id=NEW.movimentacao_id;
  IF NOT FOUND OR orig.eh_compensacao THEN
    RAISE EXCEPTION 'Evento original inválido para cancelamento' USING ERRCODE='23514';
  END IF;
  tipo := public.ach02_tipo_estorno(orig.tipo);
  IF tipo IS NULL THEN
    IF orig.tipo::text NOT IN ('avariado','descarte','troca','perda','roubo') OR NEW.natureza<>'anulacao_neutra'
       OR NEW.compensacao_mov_id IS NOT NULL THEN
      RAISE EXCEPTION 'Anulação neutra incompatível' USING ERRCODE='23514';
    END IF;
  ELSE
    SELECT * INTO comp FROM public.movimentacoes WHERE id=NEW.compensacao_mov_id;
    IF NOT FOUND OR NEW.natureza<>'com_estorno' OR NOT comp.eh_compensacao
       OR comp.tipo<>tipo OR comp.epi_id<>orig.epi_id OR comp.quantidade<>orig.quantidade
       OR comp.colaborador_id IS DISTINCT FROM orig.colaborador_id
       OR comp.usuario_responsavel IS DISTINCT FROM NEW.cancelado_por
       OR comp.retifica_movimentacao_id IS NOT NULL OR comp.troca_de_movimentacao_id IS NOT NULL
       OR EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos WHERE movimentacao_id=comp.id) THEN
      RAISE EXCEPTION 'Compensação incompatível com evento original' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.ach02_validar_compensacao_orfa() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NEW.eh_compensacao AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos
    WHERE compensacao_mov_id=NEW.id AND natureza='com_estorno') THEN
    RAISE EXCEPTION 'Compensação órfã no COMMIT' USING ERRCODE='23514';
  END IF;
  -- Verificação final bidirecional: uma troca não pode ter duas entregas vigentes.
  IF NEW.troca_de_movimentacao_id IS NOT NULL AND (SELECT count(*) FROM public.movimentacoes m
    WHERE m.troca_de_movimentacao_id=NEW.troca_de_movimentacao_id
      AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos c WHERE c.movimentacao_id=m.id))>1 THEN
    RAISE EXCEPTION 'Troca reutilizada' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

-- Helper não exposto: chamado após colaboradores e EPIs ordenados e evento travado.
CREATE OR REPLACE FUNCTION public.ach02_exigir_folha(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE orig public.movimentacoes%ROWTYPE;
BEGIN
  SELECT * INTO orig FROM public.movimentacoes WHERE id=p_id;
  IF NOT FOUND OR orig.tipo<>'entrega' OR orig.eh_compensacao OR orig.colaborador_id IS NULL THEN
    RAISE EXCEPTION 'Entrega válida não encontrada' USING ERRCODE='P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos WHERE movimentacao_id=p_id)
    OR EXISTS (SELECT 1 FROM public.movimentacoes WHERE retifica_movimentacao_id=p_id) THEN
    RAISE EXCEPTION 'Entrega cancelada/intermediária; opere na folha ativa' USING ERRCODE='23514';
  END IF;
  -- Ausência de prova não é prova de ausência: qualquer troca sem vínculo estrutural
  -- do colaborador bloqueia a operação. Não se associa por timestamp/motivo/EPI.
  IF EXISTS (SELECT 1 FROM public.movimentacoes t WHERE t.colaborador_id=orig.colaborador_id AND t.tipo='troca'
    AND NOT EXISTS (SELECT 1 FROM public.movimentacoes e WHERE e.troca_de_movimentacao_id=t.id)) THEN
    RAISE EXCEPTION 'Troca sem vínculo inequívoco: conciliação necessária' USING ERRCODE='P0002';
  END IF;
END $$;

-- Contrato canônico único; aborta em sobrecarga desconhecida, não usa CASCADE.
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT * FROM pg_catalog.pg_proc WHERE pronamespace='public'::regnamespace AND proname='editar_entrega' LOOP
    IF p.proargtypes::text NOT IN ('2950 2950 23 1184 25','2950 2950 23 1184 25 2950')
      OR p.prorettype<>'void'::regtype OR p.proargnames IS DISTINCT FROM
        (CASE WHEN p.pronargs=5 THEN ARRAY['p_mov_id','p_epi_id','p_quantidade','p_data_movimentacao','p_observacao']::text[]
        ELSE ARRAY['p_mov_id','p_epi_id','p_quantidade','p_data_movimentacao','p_observacao','p_colaborador_id']::text[] END) THEN
      RAISE EXCEPTION 'ACH-02L: assinatura editar_entrega divergente' USING ERRCODE='23514';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('public.editar_entrega(uuid,uuid,integer,timestamptz,text)') IS NOT NULL THEN
    DROP FUNCTION public.editar_entrega(uuid,uuid,integer,timestamptz,text);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.editar_entrega(p_mov_id uuid,p_epi_id uuid,p_quantidade integer,
  p_data_movimentacao timestamptz,p_observacao text,p_colaborador_id uuid DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE orig public.movimentacoes%ROWTYPE; initial public.movimentacoes%ROWTYPE;
  dest uuid; comp uuid; uid uuid:=auth.uid(); n integer;
BEGIN
  IF uid IS NULL OR NOT (COALESCE(app_auth.has_role(uid,'admin'),false)
    OR COALESCE(app_auth.has_role(uid,'tecnico'),false) OR COALESCE(app_auth.has_role(uid,'almoxarife'),false)) THEN
    RAISE EXCEPTION 'Perfil sem autorização' USING ERRCODE='42501';
  END IF;
  IF p_quantidade IS NULL OR p_quantidade<1 OR p_epi_id IS NULL THEN
    RAISE EXCEPTION 'EPI/quantidade inválidos' USING ERRCODE='23514';
  END IF;
  SELECT * INTO initial FROM public.movimentacoes WHERE id=p_mov_id;
  IF NOT FOUND OR initial.colaborador_id IS NULL THEN
    RAISE EXCEPTION 'Entrega/colaborador não encontrado' USING ERRCODE='P0002';
  END IF;
  dest:=COALESCE(p_colaborador_id,initial.colaborador_id);
  -- Ordem: colaboradores UUID ASC -> EPIs UUID ASC -> evento -> cancelamento.
  PERFORM 1 FROM public.colaboradores WHERE id IN(initial.colaborador_id,dest) ORDER BY id FOR UPDATE;
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>(CASE WHEN dest=initial.colaborador_id THEN 1 ELSE 2 END) THEN
    RAISE EXCEPTION 'Colaborador não encontrado' USING ERRCODE='P0002';
  END IF;
  IF dest<>initial.colaborador_id AND NOT EXISTS (SELECT 1 FROM public.colaboradores WHERE id=dest AND status='ativo') THEN
    RAISE EXCEPTION 'Destinatário deve estar ativo' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM public.epis WHERE id IN(initial.epi_id,p_epi_id) ORDER BY id FOR UPDATE;
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>(CASE WHEN p_epi_id=initial.epi_id THEN 1 ELSE 2 END) THEN
    RAISE EXCEPTION 'EPI não encontrado' USING ERRCODE='P0002';
  END IF;
  SELECT * INTO orig FROM public.movimentacoes WHERE id=p_mov_id FOR UPDATE;
  IF orig IS DISTINCT FROM initial THEN
    RAISE EXCEPTION 'Evento mudou após leitura inicial' USING ERRCODE='40001';
  END IF;
  PERFORM public.ach02_exigir_folha(p_mov_id);
  IF orig.troca_de_movimentacao_id IS NOT NULL AND (dest<>orig.colaborador_id OR p_epi_id<>orig.epi_id) THEN
    RAISE EXCEPTION 'Vínculo de troca deve ser preservado' USING ERRCODE='23514';
  END IF;
  INSERT INTO public.movimentacoes(tipo,epi_id,colaborador_id,quantidade,motivo,usuario_responsavel,eh_compensacao)
    VALUES('ajuste_entrada',orig.epi_id,orig.colaborador_id,orig.quantidade,'Estorno de retificação ACH-02L',uid,true) RETURNING id INTO comp;
  INSERT INTO public.movimentacoes_cancelamentos(movimentacao_id,natureza,compensacao_mov_id,motivo,cancelado_por)
    VALUES(orig.id,'com_estorno',comp,'Retificação de entrega',uid);
  -- O trigger existente aplica a nova baixa; qualquer falha reverte TUDO.
  INSERT INTO public.movimentacoes(tipo,epi_id,colaborador_id,quantidade,data_movimentacao,observacao,motivo,
      usuario_responsavel,retifica_movimentacao_id,troca_de_movimentacao_id)
    VALUES('entrega',p_epi_id,dest,p_quantidade,COALESCE(p_data_movimentacao,orig.data_movimentacao),
      p_observacao,orig.motivo,uid,orig.id,orig.troca_de_movimentacao_id);
END $$;

CREATE OR REPLACE FUNCTION public.excluir_entrega(p_mov_id uuid,p_usuario uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE initial public.movimentacoes%ROWTYPE; orig public.movimentacoes%ROWTYPE;
  comp uuid; uid uuid:=auth.uid();
BEGIN
  -- p_usuario preservado, mas nunca é fonte de identidade/autorização.
  IF uid IS NULL OR NOT COALESCE(app_auth.has_role(uid,'admin'),false) THEN
    RAISE EXCEPTION 'Apenas administradores podem cancelar' USING ERRCODE='42501';
  END IF;
  SELECT * INTO initial FROM public.movimentacoes WHERE id=p_mov_id;
  IF NOT FOUND OR initial.colaborador_id IS NULL THEN
    RAISE EXCEPTION 'Entrega/colaborador não encontrado' USING ERRCODE='P0002';
  END IF;
  PERFORM 1 FROM public.colaboradores WHERE id=initial.colaborador_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Colaborador não encontrado' USING ERRCODE='P0002'; END IF;
  PERFORM 1 FROM public.epis WHERE id=initial.epi_id FOR UPDATE;
  SELECT * INTO orig FROM public.movimentacoes WHERE id=p_mov_id FOR UPDATE;
  IF orig IS DISTINCT FROM initial THEN RAISE EXCEPTION 'Evento mudou' USING ERRCODE='40001'; END IF;
  PERFORM public.ach02_exigir_folha(p_mov_id);
  IF orig.troca_de_movimentacao_id IS NOT NULL OR EXISTS
    (SELECT 1 FROM public.movimentacoes WHERE troca_de_movimentacao_id=orig.id) THEN
    RAISE EXCEPTION 'Cancelamento de entrega vinculada exige conciliação' USING ERRCODE='23514';
  END IF;
  INSERT INTO public.movimentacoes(tipo,epi_id,colaborador_id,quantidade,motivo,usuario_responsavel,eh_compensacao)
    VALUES('ajuste_entrada',orig.epi_id,orig.colaborador_id,orig.quantidade,'Estorno de cancelamento ACH-02L',uid,true) RETURNING id INTO comp;
  INSERT INTO public.movimentacoes_cancelamentos(movimentacao_id,natureza,compensacao_mov_id,motivo,cancelado_por)
    VALUES(orig.id,'com_estorno',comp,'Cancelamento de entrega',uid);
END $$;

-- Criar triggers apenas quando ausentes; reexecução rejeita definições divergentes.
DO $$
DECLARE spec record; t record;
BEGIN
  FOR spec IN SELECT * FROM (VALUES
    ('movimentacoes','ach02_mov_imutavel','ach02_bloquear_mutacao',27,false,'BEFORE UPDATE OR DELETE FOR EACH ROW'),
    ('movimentacoes','ach02_mov_truncate','ach02_bloquear_mutacao',34,false,'BEFORE TRUNCATE FOR EACH STATEMENT'),
    ('movimentacoes_cancelamentos','ach02_canc_imutavel','ach02_bloquear_mutacao',27,false,'BEFORE UPDATE OR DELETE FOR EACH ROW'),
    ('movimentacoes_cancelamentos','ach02_canc_truncate','ach02_bloquear_mutacao',34,false,'BEFORE TRUNCATE FOR EACH STATEMENT'),
    ('movimentacoes','ach02_evento_insert','ach02_validar_evento',7,false,'BEFORE INSERT FOR EACH ROW'),
    ('movimentacoes_cancelamentos','trg_validar_cancelamento_defer','ach02_validar_cancelamento',5,true,'AFTER INSERT DEFERRABLE INITIALLY DEFERRED FOR EACH ROW'),
    ('movimentacoes','trg_validar_compensacao_orfa_defer','ach02_validar_compensacao_orfa',5,true,'AFTER INSERT DEFERRABLE INITIALLY DEFERRED FOR EACH ROW'),
    ('movimentacoes_cancelamentos','ach02_cancelamento_auditoria','registrar_auditoria',5,false,'AFTER INSERT FOR EACH ROW')
  ) AS s(tbl,name,fn,mask,defer,clause) LOOP
    SELECT * INTO t FROM pg_catalog.pg_trigger WHERE tgrelid=pg_catalog.to_regclass('public.'||spec.tbl) AND tgname=spec.name;
    IF FOUND THEN
      IF t.tgtype<>spec.mask OR t.tgdeferrable IS DISTINCT FROM spec.defer OR t.tginitdeferred IS DISTINCT FROM spec.defer
        OR t.tgfoid<>pg_catalog.to_regprocedure('public.'||spec.fn||'()') OR t.tgenabled<>'O'
        OR t.tgnargs<>0 OR t.tgqual IS NOT NULL OR t.tgattr::text<>'' THEN
        RAISE EXCEPTION 'ACH-02L: trigger divergente: %',spec.name USING ERRCODE='23514';
      END IF;
    ELSE
      EXECUTE format('CREATE %s TRIGGER %I %s ON public.%I %s EXECUTE FUNCTION public.%I()',
        CASE WHEN spec.defer THEN 'CONSTRAINT' ELSE '' END,spec.name,
        CASE WHEN spec.defer THEN 'AFTER INSERT' ELSE split_part(spec.clause,' FOR EACH ',1) END,spec.tbl,
        CASE WHEN spec.defer THEN 'DEFERRABLE INITIALLY DEFERRED FOR EACH ROW'
          ELSE 'FOR EACH '||split_part(spec.clause,' FOR EACH ',2) END,spec.fn);
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE VIEW public.movimentacoes_vigentes WITH (security_invoker=true) AS
  SELECT m.* FROM public.movimentacoes m WHERE NOT m.eh_compensacao
    AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos c WHERE c.movimentacao_id=m.id);
REVOKE ALL ON public.movimentacoes_vigentes FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.movimentacoes_vigentes TO authenticated,service_role;

-- Roles REST não são proprietários das SECURITY DEFINER; revogar escrita direta
-- de service_role não impede RPCs: executam como lovable (verificado abaixo).
-- BYPASSRLS sozinho não concede privilégios de tabela. SELECT é preservado.
REVOKE INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER ON public.movimentacoes,public.movimentacoes_cancelamentos
  FROM PUBLIC,anon,authenticated,service_role;
DO $$
DECLARE tbl text; cols text; r text; f record;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['movimentacoes','movimentacoes_cancelamentos'] LOOP
    SELECT string_agg(quote_ident(attname),',') INTO cols FROM pg_catalog.pg_attribute
      WHERE attrelid=pg_catalog.to_regclass('public.'||tbl) AND attnum>0 AND NOT attisdropped;
    EXECUTE format('REVOKE INSERT (%s),UPDATE (%s),REFERENCES (%s) ON public.%I FROM PUBLIC,anon,authenticated,service_role',cols,cols,cols,tbl);
    FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF pg_catalog.has_any_column_privilege(r,'public.'||tbl,'INSERT')
        OR pg_catalog.has_any_column_privilege(r,'public.'||tbl,'UPDATE')
        OR pg_catalog.has_table_privilege(r,'public.'||tbl,'DELETE,TRUNCATE,TRIGGER,REFERENCES') THEN
        RAISE EXCEPTION 'ACH-02L: privilégio herdado incompatível: %/%',r,tbl USING ERRCODE='42501';
      END IF;
    END LOOP;
  END LOOP;
  FOR f IN SELECT p.oid FROM pg_catalog.pg_proc p WHERE p.pronamespace='public'::regnamespace
      AND (p.proname LIKE 'ach02_%' OR p.proname IN ('editar_entrega','excluir_entrega')) LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO lovable',f.oid::regprocedure);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',f.oid::regprocedure);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.editar_entrega(uuid,uuid,integer,timestamptz,text,uuid),
  public.excluir_entrega(uuid,uuid) TO authenticated,service_role;
GRANT SELECT ON public.movimentacoes TO authenticated,service_role;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.pronamespace='public'::regnamespace
      AND p.proname IN ('editar_entrega','excluir_entrega') AND
      (p.proowner<>'lovable'::regrole OR NOT p.prosecdef
       OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[])) THEN
    RAISE EXCEPTION 'ACH-02L: modelo SECURITY DEFINER incompatível' USING ERRCODE='42501';
  END IF;
END $$;
COMMIT;
