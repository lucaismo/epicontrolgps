-- EPI Guard — ACH-02L: migration oficial consolidada (Etapa 2).
-- Consolida database/staging/c2_corrections/01, 02, 03, 04 e 05 (com B10 e B04 da Etapa 1).
--
-- NÃO APLICADA. Este arquivo fica fora das pastas lidas pelo aplicador de migrations.
-- A aplicação em qualquer banco remoto exige autorização expressa do responsável
-- pelo projeto e deve submeter este conteúdo byte a byte pelo mecanismo oficial.
--
-- Sem BEGIN/COMMIT: o aplicador oficial executa cada migration em uma única transação.
-- A tabela temporária de referência (ON COMMIT DROP) depende dessa transação única.
-- Nenhum registro histórico é lido para gravação; nenhum vínculo é inferido.
--
-- Origem de cada seção:
--   0  pré-condições (substitui as guardas de ambiente local dos patches)
--   1  patch 01 — contenção de RPCs (excluir_entrega do patch 01 é substituída pela seção 4)
--   2  patch 02 — grants de epis e movimentacoes
--   3  patch 04 — inventário (inclui a autoria de finalizar_inventario do patch 03)
--   4  patch 05 — ledger append-only, cancelamentos, retificações, vínculo de troca,
--      ordem global de locks (inclui a autoria de registrar_entrega_multipla do patch 03)

-- ===== 0. Pré-condições: falha fechada, nada é alterado se alguma não valer =====
DO $$
DECLARE v_owner oid; t text; f text; r text;
BEGIN
  SELECT ro.oid INTO v_owner FROM pg_catalog.pg_roles ro WHERE ro.rolname = current_user;
  -- As funções SECURITY DEFINER desta migration pertencem a quem a aplica. Esse papel
  -- precisa ser o proprietário das tabelas operacionais, sem RLS forçada sobre ele.
  FOREACH t IN ARRAY ARRAY['movimentacoes','epis','colaboradores','inventarios','inventario_itens'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
        WHERE c.oid = pg_catalog.to_regclass('public.' || t) AND c.relkind = 'r'
          AND c.relowner = v_owner AND NOT c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'ACH-02L: % não pertence a % ou tem RLS forçada', t, current_user USING ERRCODE = '42501';
    END IF;
  END LOOP;
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF pg_catalog.to_regrole(r) IS NULL THEN
      RAISE EXCEPTION 'ACH-02L: role % ausente', r USING ERRCODE = '42704';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles ro WHERE ro.rolname = r
        AND (ro.rolsuper OR pg_catalog.pg_has_role(ro.oid, v_owner, 'MEMBER'))) THEN
      RAISE EXCEPTION 'ACH-02L: role REST % pode assumir o proprietário', r USING ERRCODE = '42501';
    END IF;
  END LOOP;
  -- Dependências que esta migration substitui ou chama, com a assinatura atual.
  FOREACH f IN ARRAY ARRAY[
    'auth.uid()',
    'app_auth.has_role(uuid,public.app_role)',
    'public.registrar_auditoria()',
    'public.aplicar_movimentacao_estoque()',
    'public.registrar_entrega_atomica(uuid,uuid,integer,text,timestamptz,uuid,text,uuid,integer,text,text)',
    'public.registrar_entrada_estoque(uuid,integer,text,text,uuid)',
    'public.registrar_entrega_multipla(uuid,jsonb,text,timestamptz,uuid)',
    'public.excluir_entrega(uuid,uuid)',
    'public.finalizar_inventario(uuid,uuid)',
    'public.excluir_inventario(uuid)'] LOOP
    IF pg_catalog.to_regprocedure(f) IS NULL THEN
      RAISE EXCEPTION 'ACH-02L: dependência ausente: %', f USING ERRCODE = '42883';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger tg
      WHERE tg.tgrelid = 'public.movimentacoes'::regclass AND tg.tgname = 'trg_aplicar_movimentacao'
        AND tg.tgfoid = 'public.aplicar_movimentacao_estoque()'::regprocedure AND tg.tgenabled = 'O') THEN
    RAISE EXCEPTION 'ACH-02L: trigger de estoque ausente ou divergente' USING ERRCODE = '42883';
  END IF;
END $$;

-- ===== 1. Patch 01 — contenção de RPCs =====
-- PUBLIC também é removido para impedir EXECUTE herdado; service_role é preservado.
REVOKE EXECUTE ON FUNCTION public.registrar_entrega_atomica(
  uuid, uuid, integer, text, timestamptz, uuid, text, uuid, integer, text, text
) FROM PUBLIC, authenticated, anon;

-- Contrato do frontend preservado (inclui p_usuario); identidade vem da sessão.
CREATE OR REPLACE FUNCTION public.registrar_entrada_estoque(
  p_epi_id uuid,
  p_quantidade integer,
  p_motivo text,
  p_observacao text,
  p_usuario uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_usuario uuid := auth.uid();
BEGIN
  IF v_usuario IS NULL THEN
    RAISE EXCEPTION 'Autenticação obrigatória' USING ERRCODE = '42501';
  END IF;
  IF NOT (COALESCE(app_auth.has_role(v_usuario, 'admin'), false)
          OR COALESCE(app_auth.has_role(v_usuario, 'tecnico'), false)
          OR COALESCE(app_auth.has_role(v_usuario, 'almoxarife'), false)) THEN
    RAISE EXCEPTION 'Perfil sem permissão para registrar entrada de estoque' USING ERRCODE = '42501';
  END IF;
  IF p_quantidade IS NULL OR p_quantidade <= 0 THEN
    RAISE EXCEPTION 'Quantidade deve ser maior que zero';
  END IF;
  INSERT INTO public.movimentacoes (tipo, epi_id, quantidade, motivo, observacao, usuario_responsavel)
    VALUES ('entrada_estoque', p_epi_id, p_quantidade, p_motivo, p_observacao, v_usuario);
END;
$$;

-- ===== 2. Patch 02 — grants de epis e movimentacoes =====
REVOKE UPDATE ON TABLE public.epis FROM PUBLIC, authenticated, anon;
REVOKE INSERT ON TABLE public.movimentacoes FROM PUBLIC, authenticated, anon;

-- Grants de tabela e de coluna são independentes. Remover também grants
-- explícitos preexistentes por coluna, antes de estabelecer a lista permitida.
DO $$
DECLARE
  cols text;
BEGIN
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO cols
    FROM pg_attribute WHERE attrelid = 'public.epis'::regclass
      AND attnum > 0 AND NOT attisdropped;
  EXECUTE format('REVOKE UPDATE (%s) ON TABLE public.epis FROM PUBLIC, authenticated, anon', cols);
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO cols
    FROM pg_attribute WHERE attrelid = 'public.movimentacoes'::regclass
      AND attnum > 0 AND NOT attisdropped;
  EXECUTE format('REVOKE INSERT (%s) ON TABLE public.movimentacoes FROM PUBLIC, authenticated, anon', cols);
END;
$$;

-- Lista exata de basePayload em src/routes/_app/epis.tsx:302-309.
-- id, created_at, updated_at e estoque_atual não são editáveis diretamente.
GRANT UPDATE (nome, categoria, ca, modelo, tamanho, codigo_produto,
  estoque_minimo, custo_unitario, dias_seguranca, localizacao, status)
  ON TABLE public.epis TO authenticated;

-- Falhar fechado caso memberships/ownership tragam permissões herdadas.
-- Não revogar privilégios de owners ou de papéis de serviço silenciosamente.
DO $$
DECLARE
  role_name text;
  col_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['authenticated', 'anon'] LOOP
    IF has_column_privilege(role_name, 'public.epis', 'estoque_atual', 'UPDATE')
       OR has_table_privilege(role_name, 'public.epis', 'UPDATE')
       OR has_any_column_privilege(role_name, 'public.movimentacoes', 'INSERT') THEN
      RAISE EXCEPTION 'C2: privilégio efetivo incompatível para %', role_name;
    END IF;
    FOR col_name IN SELECT attname FROM pg_attribute
      WHERE attrelid = 'public.epis'::regclass AND attnum > 0 AND NOT attisdropped
    LOOP
      IF (role_name = 'anon' OR col_name <> ALL(ARRAY[
          'nome','categoria','ca','modelo','tamanho','codigo_produto','estoque_minimo',
          'custo_unitario','dias_seguranca','localizacao','status']))
          AND has_column_privilege(role_name, 'public.epis', col_name, 'UPDATE') THEN
        RAISE EXCEPTION 'C2: privilégio efetivo incompatível para % na coluna %', role_name, col_name;
      END IF;
    END LOOP;
  END LOOP;
END;
$$;

-- ===== 3. Patch 04 — inventário =====
-- 1. Sentinela de status do cabeçalho para INSERT/UPDATE/DELETE de itens.
-- SECURITY DEFINER: o FOR SHARE no cabeçalho não depende de grants/RLS do chamador;
-- a autorização da escrita do item continua sendo a RLS de inventario_itens.
CREATE OR REPLACE FUNCTION public.trg_validar_inventario_item_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ids uuid[];
  v_id uuid;
  v_status public.inventario_status;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_ids := ARRAY[NEW.inventario_id];
  ELSIF TG_OP = 'DELETE' THEN
    v_ids := ARRAY[OLD.inventario_id];
  ELSIF NEW.inventario_id IS DISTINCT FROM OLD.inventario_id THEN
    -- Transferência: os dois cabeçalhos em ordem canônica de UUID.
    v_ids := ARRAY(SELECT x FROM unnest(ARRAY[OLD.inventario_id, NEW.inventario_id]) x ORDER BY x);
  ELSE
    v_ids := ARRAY[NEW.inventario_id];
  END IF;

  FOREACH v_id IN ARRAY v_ids LOOP
    SELECT i.status INTO v_status FROM public.inventarios i WHERE i.id = v_id FOR SHARE;
    IF NOT FOUND THEN
      -- DELETE em cascata a partir do próprio cabeçalho: ele já foi removido nesta transação.
      IF TG_OP = 'DELETE' THEN
        CONTINUE;
      END IF;
      RAISE EXCEPTION 'Inventário não encontrado' USING ERRCODE = '23503';
    END IF;
    IF v_status = 'finalizado' THEN
      RAISE EXCEPTION 'Inventário finalizado não aceita alterações de itens.' USING ERRCODE = '23514';
    END IF;
  END LOOP;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.trg_validar_inventario_item_status() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_validar_inventario_item_status ON public.inventario_itens;
CREATE TRIGGER trg_validar_inventario_item_status
  BEFORE INSERT OR UPDATE OR DELETE ON public.inventario_itens
  FOR EACH ROW EXECUTE FUNCTION public.trg_validar_inventario_item_status();

-- 2. finalizar_inventario: contrato, autorização e autoria da C2.5 preservados.
CREATE OR REPLACE FUNCTION public.finalizar_inventario(p_inventario_id uuid, p_usuario uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  rec RECORD;
  diff INTEGER;
  inv_local TEXT;
  inv_status public.inventario_status;
  v_usuario uuid := auth.uid();
BEGIN
  -- p_usuario mantido apenas por compatibilidade; não é lido.
  IF v_usuario IS NULL THEN
    RAISE EXCEPTION 'Sessão sem usuário autenticado.' USING ERRCODE = '42501';
  END IF;
  IF NOT (app_auth.has_role(v_usuario, 'admin') OR app_auth.has_role(v_usuario, 'tecnico') OR app_auth.has_role(v_usuario, 'almoxarife')) THEN
    RAISE EXCEPTION 'Perfil sem permissão para finalizar inventários.' USING ERRCODE = '42501';
  END IF;

  -- Existência pelo FOUND do lock, não por inv_local IS NULL.
  SELECT i.local, i.status INTO inv_local, inv_status
  FROM public.inventarios i WHERE i.id = p_inventario_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inventário não encontrado' USING ERRCODE = 'P0002';
  END IF;
  IF inv_status = 'finalizado' THEN
    RAISE EXCEPTION 'Inventário já finalizado.' USING ERRCODE = '22000';
  END IF;

  -- EPIs divergentes travados em ordem canônica antes de qualquer movimentação.
  PERFORM 1 FROM public.epis e
  WHERE e.id IN (SELECT it.epi_id FROM public.inventario_itens it
                 WHERE it.inventario_id = p_inventario_id
                   AND it.quantidade_contada IS NOT NULL
                   AND it.quantidade_contada <> it.quantidade_sistema)
  ORDER BY e.id FOR UPDATE;

  FOR rec IN
    SELECT it.epi_id, it.quantidade_sistema, it.quantidade_contada
    FROM public.inventario_itens it
    WHERE it.inventario_id = p_inventario_id AND it.quantidade_contada IS NOT NULL
    ORDER BY it.epi_id
  LOOP
    diff := rec.quantidade_contada - rec.quantidade_sistema;
    IF diff > 0 THEN
      INSERT INTO public.movimentacoes (tipo, epi_id, quantidade, motivo, observacao, usuario_responsavel)
      VALUES ('ajuste_entrada', rec.epi_id, diff,
              'Ajuste de inventário', 'Inventário "' || inv_local || '"', v_usuario);
    ELSIF diff < 0 THEN
      INSERT INTO public.movimentacoes (tipo, epi_id, quantidade, motivo, observacao, usuario_responsavel)
      VALUES ('ajuste_saida', rec.epi_id, -diff,
              'Ajuste de inventário', 'Inventário "' || inv_local || '"', v_usuario);
    END IF;
  END LOOP;

  UPDATE public.inventarios SET status = 'finalizado', data_fim = now()
  WHERE id = p_inventario_id;
END;
$$;

-- 3. excluir_inventario: somente admin; itens antes do cabeçalho (mesma ordem do autosave).
CREATE OR REPLACE FUNCTION public.excluir_inventario(p_inventario_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  st public.inventario_status;
BEGIN
  IF auth.uid() IS NULL OR NOT app_auth.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'Apenas administradores podem executar esta operação.' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.inventario_itens it
  WHERE it.inventario_id = p_inventario_id ORDER BY it.id FOR UPDATE;
  SELECT i.status INTO st FROM public.inventarios i WHERE i.id = p_inventario_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inventário não encontrado' USING ERRCODE = 'P0002';
  END IF;
  IF st = 'finalizado' THEN
    RAISE EXCEPTION 'Inventários finalizados não podem ser excluídos' USING ERRCODE = '22000';
  END IF;
  DELETE FROM public.inventario_itens WHERE inventario_id = p_inventario_id;
  DELETE FROM public.inventarios WHERE id = p_inventario_id;
END;
$$;

-- ===== 4. Patch 05 — ledger append-only (com B10 e B04) =====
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
-- Etapa 2: o ACL da tabela nova não pode depender de privilégios padrão do ambiente.
REVOKE ALL ON public.movimentacoes_cancelamentos FROM PUBLIC, anon, authenticated, service_role;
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

-- Etapa 1 / B04: item-base = nome do EPI sem o sufixo de tamanho ("Camisa M" -> "camisa").
-- Fonte única da regra usada pela troca automática e pela validação do vínculo.
CREATE OR REPLACE FUNCTION public.ach02_item_base(p_nome text, p_tamanho text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT lower(trim(CASE WHEN coalesce(trim(p_tamanho),'') <> '' AND lower(p_nome) LIKE '% ' || lower(trim(p_tamanho))
    THEN left(p_nome, length(p_nome) - length(trim(p_tamanho))) ELSE p_nome END))
$$;

-- Etapa 1: posse vigente (ignora eventos cancelados e compensações) de um EPI por colaborador.
CREATE OR REPLACE FUNCTION public.ach02_saldo_posse(p_colaborador_id uuid, p_epi_id uuid) RETURNS bigint
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT COALESCE(SUM(CASE WHEN m.tipo::text='entrega' THEN m.quantidade
      WHEN m.tipo::text IN ('troca','devolucao_normal','avariado','descarte','perda','roubo') THEN -m.quantidade
      ELSE 0 END),0)::bigint
  FROM public.movimentacoes m
  WHERE m.colaborador_id=p_colaborador_id AND m.epi_id=p_epi_id AND NOT m.eh_compensacao
    AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos c WHERE c.movimentacao_id=m.id)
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
      OR NEW.id=troca.id OR troca.colaborador_id IS NULL
      OR troca.colaborador_id IS DISTINCT FROM NEW.colaborador_id
      OR EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos WHERE movimentacao_id=troca.id)
      OR EXISTS (SELECT 1 FROM public.movimentacoes m WHERE m.troca_de_movimentacao_id=troca.id
        AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos c WHERE c.movimentacao_id=m.id)) THEN
      RAISE EXCEPTION 'Vínculo de troca inválido ou já utilizado' USING ERRCODE='23514';
    END IF;
    -- Etapa 1 / B04. Vínculo novo (não herdado por retificação): a baixa e a entrega
    -- pertencem à mesma operação e ao mesmo item-base. O EPI pode ser outro registro
    -- (ex.: outro tamanho). Em retificações o vínculo, o EPI e o colaborador são
    -- herdados do evento pai (validado acima).
    IF NEW.retifica_movimentacao_id IS NULL THEN
      IF troca.data_movimentacao IS DISTINCT FROM NEW.data_movimentacao THEN
        RAISE EXCEPTION 'Troca e entrega vinculadas devem pertencer à mesma operação' USING ERRCODE='23514';
      END IF;
      IF (SELECT public.ach02_item_base(e.nome,e.tamanho) FROM public.epis e WHERE e.id=troca.epi_id)
         IS DISTINCT FROM
         (SELECT public.ach02_item_base(e.nome,e.tamanho) FROM public.epis e WHERE e.id=NEW.epi_id) THEN
        RAISE EXCEPTION 'Troca vinculada exige EPIs do mesmo item' USING ERRCODE='23514';
      END IF;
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
DECLARE orig public.movimentacoes%ROWTYPE; amb uuid;
BEGIN
  SELECT * INTO orig FROM public.movimentacoes WHERE id=p_id;
  IF NOT FOUND OR orig.tipo<>'entrega' OR orig.eh_compensacao OR orig.colaborador_id IS NULL THEN
    RAISE EXCEPTION 'Entrega válida não encontrada' USING ERRCODE='P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos WHERE movimentacao_id=p_id)
    OR EXISTS (SELECT 1 FROM public.movimentacoes WHERE retifica_movimentacao_id=p_id) THEN
    RAISE EXCEPTION 'Entrega cancelada/intermediária; opere na folha ativa' USING ERRCODE='23514';
  END IF;
  -- Etapa 1 / B04: proteção contextual. Nenhum vínculo é inferido nem gravado; uma troca
  -- vigente sem vínculo estrutural só bloqueia a entrega (ou um ancestral dela na cadeia
  -- de retificação) com a qual pode estar relacionada:
  --   (a) mesma data/hora do mesmo colaborador: a entrega pode ser a metade nova da troca;
  --   (b) mesmo EPI do mesmo colaborador, com troca na mesma data ou posterior: a troca
  --       pode ter baixado justamente esta entrega.
  -- As demais entregas do colaborador não são afetadas.
  WITH RECURSIVE cadeia AS (
    SELECT m.id,m.colaborador_id,m.epi_id,m.data_movimentacao,m.retifica_movimentacao_id
      FROM public.movimentacoes m WHERE m.id=p_id
    UNION ALL
    SELECT a.id,a.colaborador_id,a.epi_id,a.data_movimentacao,a.retifica_movimentacao_id
      FROM cadeia k JOIN public.movimentacoes a ON a.id=k.retifica_movimentacao_id)
  SELECT t.id INTO amb FROM public.movimentacoes t JOIN cadeia k ON k.colaborador_id=t.colaborador_id
    AND (t.data_movimentacao=k.data_movimentacao
      OR (t.epi_id=k.epi_id AND t.data_movimentacao>=k.data_movimentacao))
  WHERE t.tipo='troca' AND NOT t.eh_compensacao
    AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos c WHERE c.movimentacao_id=t.id)
    AND NOT EXISTS (SELECT 1 FROM public.movimentacoes e WHERE e.troca_de_movimentacao_id=t.id)
  ORDER BY t.data_movimentacao,t.id LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Troca sem vínculo inequívoco (%) relacionada a esta entrega: conciliação necessária',amb
      USING ERRCODE='P0002';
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
  -- Etapa 1: a posse desta entrega pode já ter sido baixada por evento posterior.
  IF public.ach02_saldo_posse(orig.colaborador_id,orig.epi_id)-orig.quantidade
     +(CASE WHEN dest=orig.colaborador_id AND p_epi_id=orig.epi_id THEN p_quantidade ELSE 0 END)<0 THEN
    RAISE EXCEPTION 'Posse desta entrega já baixada por evento posterior; retificação bloqueada' USING ERRCODE='23514';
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
  -- Etapa 1: a posse desta entrega pode já ter sido baixada por evento posterior.
  IF public.ach02_saldo_posse(orig.colaborador_id,orig.epi_id)<orig.quantidade THEN
    RAISE EXCEPTION 'Posse desta entrega já baixada por evento posterior; cancelamento bloqueado' USING ERRCODE='23514';
  END IF;
  INSERT INTO public.movimentacoes(tipo,epi_id,colaborador_id,quantidade,motivo,usuario_responsavel,eh_compensacao)
    VALUES('ajuste_entrada',orig.epi_id,orig.colaborador_id,orig.quantidade,'Estorno de cancelamento ACH-02L',uid,true) RETURNING id INTO comp;
  INSERT INTO public.movimentacoes_cancelamentos(movimentacao_id,natureza,compensacao_mov_id,motivo,cancelado_por)
    VALUES(orig.id,'com_estorno',comp,'Cancelamento de entrega',uid);
END $$;

-- Etapa 1 / B10 + B04. Ordem global de locks, igual à de editar_entrega/excluir_entrega:
--   colaborador(es) FOR UPDATE (UUID ASC) -> EPIs FOR UPDATE (UUID ASC) -> eventos.
-- finalizar_inventario usa cabeçalho -> EPIs (UUID ASC) e nunca trava colaborador;
-- o trigger de estoque só re-trava um EPI já travado pela mesma transação.
-- Contrato, owner, ACL e search_path preservados (CREATE OR REPLACE).
CREATE OR REPLACE FUNCTION public.registrar_entrega_multipla(p_colaborador_id uuid, p_itens jsonb, p_observacao text, p_data_movimentacao timestamp with time zone, p_usuario uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  item jsonb;
  v_epi_id uuid;
  v_qtd integer;
  v_cat text;
  v_nome text;
  v_item text;
  v_obs text;
  prev RECORD;
  r RECORD;
  n integer := 0;
  v_usuario uuid := auth.uid();
  v_epis uuid[];
  v_travados uuid[] := ARRAY[]::uuid[];
  v_troca_id uuid;
BEGIN
  -- C2.5: autoria derivada exclusivamente da sessão; p_usuario é mantido
  -- apenas por compatibilidade de contrato e não é lido.
  IF v_usuario IS NULL THEN
    RAISE EXCEPTION 'Sessão sem usuário autenticado.' USING ERRCODE = '42501';
  END IF;
  IF NOT (app_auth.has_role(v_usuario, 'admin') OR app_auth.has_role(v_usuario, 'tecnico') OR app_auth.has_role(v_usuario, 'almoxarife')) THEN
    RAISE EXCEPTION 'Perfil sem permissão para registrar entregas.' USING ERRCODE = '42501';
  END IF;
  IF jsonb_array_length(p_itens) < 1 OR jsonb_array_length(p_itens) > 5 THEN
    RAISE EXCEPTION 'Informe de 1 a 5 EPIs por operação.';
  END IF;

  -- B10 (1): serializa as operações do mesmo colaborador; a posse lida a seguir é estável.
  PERFORM 1 FROM public.colaboradores c WHERE c.id = p_colaborador_id FOR UPDATE;

  -- B10 (2): todos os EPIs que esta operação pode tocar = itens do pedido + EPIs em posse
  -- vigente do colaborador (únicos candidatos à substituição automática).
  SELECT array_agg(DISTINCT s.x) INTO v_epis FROM (
    SELECT (i->>'epi_id')::uuid AS x FROM jsonb_array_elements(p_itens) i
    UNION
    SELECT m.epi_id FROM public.movimentacoes m
     WHERE m.colaborador_id = p_colaborador_id AND NOT m.eh_compensacao
       AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos c WHERE c.movimentacao_id = m.id)
     GROUP BY m.epi_id
    HAVING SUM(CASE WHEN m.tipo = 'entrega' THEN m.quantidade
                    WHEN m.tipo IN ('troca','devolucao_normal','avariado','descarte','perda','roubo') THEN -m.quantidade
                    ELSE 0 END) > 0
  ) s WHERE s.x IS NOT NULL;

  -- B10 (3): locks de EPI em ordem determinística de UUID, antes de qualquer movimentação.
  FOR r IN SELECT e.id FROM public.epis e WHERE e.id = ANY(v_epis) ORDER BY e.id FOR UPDATE LOOP
    v_travados := v_travados || r.id;
  END LOOP;

  FOR item IN SELECT * FROM jsonb_array_elements(p_itens) LOOP
    v_epi_id := (item->>'epi_id')::uuid;
    v_qtd := (item->>'quantidade')::integer;
    IF v_qtd IS NULL OR v_qtd < 1 THEN RAISE EXCEPTION 'Quantidade inválida.'; END IF;

    -- item-base = nome do EPI sem o sufixo de tamanho (ex.: "Camisa M" -> "camisa")
    SELECT e.categoria, e.nome, public.ach02_item_base(e.nome, e.tamanho)
      INTO v_cat, v_nome, v_item
      FROM public.epis e WHERE e.id = v_epi_id;
    IF v_nome IS NULL THEN RAISE EXCEPTION 'EPI não encontrado.'; END IF;

    -- EPI do MESMO ITEM (qualquer tamanho) com saldo vigente em posse do colaborador;
    -- categoria não é critério. Eventos cancelados e compensações não contam como posse.
    SELECT s.epi_id, s.saldo, s.epi_nome INTO prev
      FROM (
        SELECT m.epi_id, e.nome AS epi_nome,
               SUM(CASE WHEN m.tipo = 'entrega' THEN m.quantidade
                        WHEN m.tipo IN ('troca','devolucao_normal','avariado','descarte','perda','roubo') THEN -m.quantidade
                        ELSE 0 END) AS saldo,
               MAX(m.data_movimentacao) FILTER (WHERE m.tipo = 'entrega') AS ultima
          FROM public.movimentacoes m
          JOIN public.epis e ON e.id = m.epi_id
         WHERE m.colaborador_id = p_colaborador_id
           AND NOT m.eh_compensacao
           AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos c WHERE c.movimentacao_id = m.id)
           AND public.ach02_item_base(e.nome, e.tamanho) = v_item
         GROUP BY m.epi_id, e.nome
      ) s
     WHERE s.saldo > 0
     ORDER BY s.ultima DESC NULLS LAST
     LIMIT 1;

    v_obs := p_observacao;
    v_troca_id := NULL;

    IF FOUND THEN
      -- Nunca travar um EPI fora da ordem: se a posse mudou após o pré-lock, falha e repete.
      IF NOT (prev.epi_id = ANY(v_travados)) THEN
        RAISE EXCEPTION 'Posse alterada durante a operação; repita a entrega.' USING ERRCODE = '40001';
      END IF;
      -- B04: o UUID da baixa do EPI anterior é capturado e gravado na nova entrega.
      INSERT INTO public.movimentacoes (tipo, epi_id, colaborador_id, quantidade, motivo, observacao, usuario_responsavel, data_movimentacao)
      VALUES ('troca', prev.epi_id, p_colaborador_id, LEAST(v_qtd, prev.saldo)::integer,
              'Substituição automática por nova entrega',
              'EPI anterior (' || prev.epi_nome || ') substituído por ' || v_nome,
              v_usuario, p_data_movimentacao)
      RETURNING id INTO v_troca_id;
    ELSIF EXISTS (
      -- sinaliza: há outro item da mesma categoria em posse, mas NÃO foi baixado
      SELECT 1 FROM public.movimentacoes m JOIN public.epis e ON e.id = m.epi_id
       WHERE m.colaborador_id = p_colaborador_id AND e.categoria = v_cat AND m.epi_id <> v_epi_id
         AND NOT m.eh_compensacao
         AND NOT EXISTS (SELECT 1 FROM public.movimentacoes_cancelamentos c WHERE c.movimentacao_id = m.id)
       GROUP BY m.epi_id
      HAVING SUM(CASE WHEN m.tipo = 'entrega' THEN m.quantidade
                      WHEN m.tipo IN ('troca','devolucao_normal','avariado','descarte','perda','roubo') THEN -m.quantidade
                      ELSE 0 END) > 0
    ) THEN
      v_obs := trim(coalesce(p_observacao,'') || ' [Inconsistência de troca: nenhum "' || v_nome
               || '" equivalente em posse; outro item da mesma categoria não foi baixado]');
    END IF;

    -- Sem substituição automática o vínculo permanece NULL.
    INSERT INTO public.movimentacoes (tipo, epi_id, colaborador_id, quantidade, observacao, usuario_responsavel, data_movimentacao, troca_de_movimentacao_id)
    VALUES ('entrega', v_epi_id, p_colaborador_id, v_qtd, v_obs, v_usuario, p_data_movimentacao, v_troca_id);

    n := n + 1;
  END LOOP;

  RETURN n;
END;
$function$;

-- Mesma ordem de locks no caminho legado (EXECUTE já revogado de authenticated/anon na C2.3).
-- Somente os dois pré-locks são acrescentados; regras, autoria e contrato não mudam.
CREATE OR REPLACE FUNCTION public.registrar_entrega_atomica(
  p_colaborador_id uuid,
  p_epi_id uuid,
  p_quantidade integer,
  p_observacao text,
  p_data_movimentacao timestamptz,
  p_usuario uuid,
  p_dev_tipo text,
  p_dev_epi_id uuid,
  p_dev_quantidade integer,
  p_dev_motivo text,
  p_dev_observacao text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  PERFORM 1 FROM public.colaboradores c WHERE c.id = p_colaborador_id FOR UPDATE;
  PERFORM 1 FROM public.epis e
   WHERE e.id = p_epi_id
      OR (p_dev_tipo IS NOT NULL AND p_dev_tipo <> '' AND p_dev_tipo <> 'nenhuma' AND e.id = p_dev_epi_id)
   ORDER BY e.id FOR UPDATE;

  -- registra devolução primeiro, se houver. Tudo dentro da mesma transação:
  -- se a entrega falhar, ROLLBACK desfaz também a devolução.
  IF p_dev_tipo IS NOT NULL AND p_dev_tipo <> '' AND p_dev_tipo <> 'nenhuma' THEN
    INSERT INTO public.movimentacoes (tipo, epi_id, colaborador_id, quantidade, motivo, observacao, usuario_responsavel, data_movimentacao)
    VALUES (p_dev_tipo::public.movimentacao_tipo, p_dev_epi_id, p_colaborador_id, p_dev_quantidade,
            p_dev_motivo, p_dev_observacao, p_usuario, p_data_movimentacao);
  END IF;

  INSERT INTO public.movimentacoes (tipo, epi_id, colaborador_id, quantidade, observacao, usuario_responsavel, data_movimentacao)
  VALUES ('entrega', p_epi_id, p_colaborador_id, p_quantidade, p_observacao, p_usuario, p_data_movimentacao);
END;
$$;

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
-- de service_role não impede RPCs: executam como o proprietário das tabelas (verificado abaixo).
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
    EXECUTE format('ALTER FUNCTION %s OWNER TO %I',f.oid::regprocedure,current_user);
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
      (p.proowner<>(SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname=current_user) OR NOT p.prosecdef
       OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[])) THEN
    RAISE EXCEPTION 'ACH-02L: modelo SECURITY DEFINER incompatível' USING ERRCODE='42501';
  END IF;
END $$;
