// @ts-nocheck -- script de homologação local, executado só por run_etapa3.sh com "bun run".
/**
 * Etapa 3: exercita as MESMAS funções de leitura usadas pelas telas de Entregas e da ficha
 * do colaborador, por HTTP real (PostgREST local em socket Unix) contra o cluster descartável.
 * As operações usam as RPCs com o mesmo payload das telas. Só dados sintéticos.
 */
import { createHmac } from "node:crypto";
import { PostgrestClient } from "@supabase/postgrest-js";
import {
  FONTE_LEGADA, FONTE_VIGENTES, buscarEntregasPagina, buscarMovimentacoesColaborador, calcularPosse, consultarVigentes,
} from "../../../src/lib/movimentacoes-vigentes";

const FASE = process.env.E3_FASE, SOCK = process.env.E3_SOCK, SECRET = process.env.E3_JWT_SECRET;
if (!SOCK?.startsWith("/tmp/epi-c2-pg/") || !SECRET || !["legado", "ledger"].includes(FASE ?? "")) {
  console.error("E3: executar somente por run_etapa3.sh"); process.exit(1);
}
const ADMIN = "a0000000-0000-0000-0000-000000000001", LIDER = "b0000000-0000-0000-0000-000000000003";
const SEM_PERFIL = "b0000000-0000-0000-0000-000000000004";

const b64 = (x: string | Buffer) => Buffer.from(x).toString("base64url");
function jwt(sub: string, secret = SECRET) {
  const corpo = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify({ role: "authenticated", sub, exp: Math.floor(Date.now() / 1000) + 3600 }))}`;
  return `${corpo}.${b64(createHmac("sha256", secret).update(corpo).digest())}`;
}
const pedidos: string[] = [];
function cliente(token?: string) {
  return new PostgrestClient("http://localhost", {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    fetch: (url, init) => { pedidos.push(new URL(String(url)).pathname); return fetch(url, { ...init, unix: SOCK }); },
  });
}
function sql(q: string): string {
  const r = Bun.spawnSync(["psql", "-X", "-q", "-A", "-t", "-h", "/tmp/epi-c2-pg", "-p", "55433", "-U", "lovable", "-d", "epi_c2_staging", "-v", "ON_ERROR_STOP=1", "-c", q],
    { env: { PATH: process.env.PATH, HOME: "/tmp", LC_ALL: "C" } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

let ok = 0, falhas = 0;
async function teste(nome: string, fn: () => Promise<void> | void) {
  try { await fn(); ok++; console.log(`ok   - ${nome}`); }
  catch (e: any) { falhas++; console.log(`FALHA - ${nome}\n        ${e?.message ?? JSON.stringify(e)}`); }
}
// Comparação independente da ordem das chaves dos objetos (a ordem das listas continua valendo).
const canon = (v: any): any => Array.isArray(v) ? v.map(canon)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
function igual(x: unknown, y: unknown, msg = "") {
  const a = canon(x), b = canon(y);
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} esperado ${JSON.stringify(b)}, obtido ${JSON.stringify(a)}`);
}
function verdade(v: unknown, msg: string) { if (!v) throw new Error(msg); }
async function rejeita(p: Promise<unknown>, msg: string): Promise<any> {
  try { await p; } catch (e) { return e; }
  throw new Error(`${msg}: deveria falhar`);
}

// ---- dados sintéticos (nunca dados reais) ----
const colab = (n: number) => `c3000000-0000-0000-0000-00000000000${n}`;
const EPI = {
  luvaM: "d3000000-0000-0000-0000-000000000001", luvaG: "d3000000-0000-0000-0000-000000000002",
  capacete: "d3000000-0000-0000-0000-000000000003", bota: "d3000000-0000-0000-0000-000000000004",
  oculos: "d3000000-0000-0000-0000-000000000005",
};
sql(`INSERT INTO public.colaboradores (id, nome, matricula, funcao, turno) VALUES
  ('${colab(1)}','Sintetico Etapa3 Um','930001','Operador','1'), ('${colab(2)}','Sintetico Etapa3 Dois','930002','Operador','2'),
  ('${colab(3)}','Sintetico Etapa3 Tres','930003','Operador','3'), ('${colab(4)}','Sintetico Etapa3 Quatro','930004','Operador','1'),
  ('${colab(5)}','Sintetico Etapa3 Cinco','930005','Operador','2'), ('${colab(6)}','Sintetico Etapa3 Seis','930006','Operador','3')
  ON CONFLICT (id) DO NOTHING;
 INSERT INTO public.epis (id, nome, categoria, tamanho, estoque_atual, estoque_minimo, custo_unitario) VALUES
  ('${EPI.luvaM}','Luva E3 Nitrilica M','Luvas','M',100,0,1), ('${EPI.luvaG}','Luva E3 Nitrilica G','Luvas','G',100,0,1),
  ('${EPI.capacete}','Capacete E3 Aba Frontal','Cabeça',NULL,100,0,1), ('${EPI.bota}','Bota E3 PVC 40','Calçados','40',100,0,1),
  ('${EPI.oculos}','Oculos E3 Ampla Visao','Olhos',NULL,100,0,1) ON CONFLICT (id) DO NOTHING;`);

const admin = cliente(jwt(ADMIN));
let relogio = Date.parse("2026-06-01T12:00:00Z");
const agora = () => new Date((relogio += 60_000)).toISOString();
// Mesmo payload da tela de Entregas.
async function entregar(c: string, itens: [string, number][], quando = agora()) {
  const { error } = await admin.rpc("registrar_entrega_multipla", {
    p_colaborador_id: c, p_itens: itens.map(([epi_id, quantidade]) => ({ epi_id, quantidade })), p_observacao: "E3", p_data_movimentacao: quando, p_usuario: ADMIN });
  if (error) throw error;
}
async function editar(movId: string, epiId: string, qtd: number, quando: string) {
  const { error } = await admin.rpc("editar_entrega", { p_mov_id: movId, p_epi_id: epiId, p_quantidade: qtd, p_data_movimentacao: quando, p_observacao: "E3 editada" });
  if (error) throw error;
}
async function excluir(movId: string, c = admin) {
  const { error } = await c.rpc("excluir_entrega", { p_mov_id: movId, p_usuario: ADMIN });
  if (error) throw error;
}
const pagina = (termo: string, page = 0, pageSize = 25, c = admin) => buscarEntregasPagina(c, { page, pageSize, termo });
const ficha = (n: number, c = admin) => buscarMovimentacoesColaborador(c, colab(n));
const posse = async (n: number) => Object.fromEntries(calcularPosse(await ficha(n)).map((p) => [p.epi_id, p.saldo]));
const brutas = (n: number) => Number(sql(`SELECT count(*) FROM public.movimentacoes WHERE colaborador_id='${colab(n)}'`));

if (FASE === "legado") {
  await teste("sem a visão, o banco responde relação inexistente e a leitura usa a tabela atual", async () => {
    const r = await admin.from(FONTE_VIGENTES).select("id").limit(1);
    verdade(r.error && ["PGRST205", "42P01"].includes(r.error.code), `código inesperado: ${JSON.stringify(r.error)}`);
    const lido = await consultarVigentes(admin, (q) => q.select("id").limit(1));
    igual(lido.fonte, FONTE_LEGADA);
  });
  await teste("entrega normal aparece na listagem e na posse (operação atual preservada)", async () => {
    await entregar(colab(1), [[EPI.capacete, 2]]);
    const p = await pagina("930001");
    igual([p.total, p.rows[0]?.epi_id, p.rows[0]?.quantidade, p.rows[0]?.epis?.nome, p.rows[0]?.colaboradores?.matricula],
      [1, EPI.capacete, 2, "Capacete E3 Aba Frontal", "930001"]);
    igual(await posse(1), { [EPI.capacete]: 2 });
  });
  await teste("depois da detecção, a visão não é consultada de novo nesta sessão", async () => {
    pedidos.length = 0; await pagina("930001"); await ficha(1);
    verdade(!pedidos.some((p) => p.includes(FONTE_VIGENTES)), `pedidos: ${pedidos.join(" ")}`);
  });
  await teste("troca automática (Luva M -> Luva G) também reflete na posse antes do ledger", async () => {
    await entregar(colab(3), [[EPI.luvaM, 1]]); await entregar(colab(3), [[EPI.luvaG, 1]]);
    igual(await posse(3), { [EPI.luvaG]: 1 });
  });
} else {
  const colunas = (rel: string) => sql(`SELECT string_agg(column_name||':'||udt_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema='public' AND table_name='${rel}'`);
  await teste("estrutura: a visão tem exatamente as colunas e os tipos da tabela", () => {
    igual(colunas(FONTE_VIGENTES), colunas(FONTE_LEGADA));
    for (const c of ["id", "tipo", "quantidade", "motivo", "observacao", "data_movimentacao", "usuario_responsavel", "epi_id", "colaborador_id"]) {
      verdade(colunas(FONTE_VIGENTES).includes(`${c}:`), `coluna ausente: ${c}`);
    }
  });
  await teste("estrutura: visão é security_invoker e só concede leitura a perfis autenticados", () => {
    igual(sql(`SELECT reloptions::text FROM pg_class WHERE oid='public.movimentacoes_vigentes'::regclass`), "{security_invoker=true}");
    igual(sql(`SELECT string_agg(r||':'||has_table_privilege(r,'public.movimentacoes_vigentes','SELECT')::text||':'||has_table_privilege(r,'public.movimentacoes_vigentes','INSERT,UPDATE,DELETE')::text, ',') FROM unnest(ARRAY['anon','authenticated']) r`),
      "anon:false:false,authenticated:true:false");
  });
  await teste("PostgREST resolve os relacionamentos da visão com EPIs e colaboradores", async () => {
    const r = await admin.from(FONTE_VIGENTES).select("id, epis(nome,codigo_produto), colaboradores(nome,matricula,turno)").eq("tipo", "entrega").limit(1);
    verdade(!r.error, JSON.stringify(r.error));
    verdade(r.data[0].epis?.nome && r.data[0].colaboradores?.matricula, "relacionamento vazio");
  });

  await teste("entrega normal: aparece na listagem pela visão e aumenta a posse", async () => {
    igual((await consultarVigentes(admin, (q) => q.select("id").limit(1))).fonte, FONTE_VIGENTES);
    const antes = brutas(1);
    await entregar(colab(1), [[EPI.bota, 1]]);
    igual(brutas(1), antes + 1);
    const p = await pagina("930001");
    verdade(p.rows.some((r) => r.epi_id === EPI.bota && r.quantidade === 1 && r.responsavel?.nome), "entrega ausente ou sem responsável");
    igual((await posse(1))[EPI.bota], 1);
  });

  await teste("entrega múltipla: todos os itens aparecem, com as quantidades certas", async () => {
    await entregar(colab(2), [[EPI.bota, 1], [EPI.oculos, 2], [EPI.capacete, 1]]);
    const p = await pagina("930002");
    igual(p.total, 3);
    igual(Object.fromEntries(p.rows.map((r) => [r.epi_id, r.quantidade])), { [EPI.bota]: 1, [EPI.oculos]: 2, [EPI.capacete]: 1 });
    igual(await posse(2), { [EPI.bota]: 1, [EPI.oculos]: 2, [EPI.capacete]: 1 });
  });
  await teste("paginação: itens da mesma operação (mesma data) não se repetem nem somem entre páginas", async () => {
    const ids: string[] = [];
    for (let pg = 0; pg < 3; pg++) { const p = await pagina("930002", pg, 1); igual([p.total, p.rows.length], [3, 1]); ids.push(p.rows[0].id); }
    igual(new Set(ids).size, 3);
  });
  await teste("busca por nome de EPI e por colaborador continua filtrando", async () => {
    const porEpi = await pagina("Oculos E3");
    verdade(porEpi.total >= 1 && porEpi.rows.every((r) => r.epi_id === EPI.oculos), "filtro por EPI");
    igual((await pagina("Sintetico Etapa3 Dois")).total, 3);
    igual(await pagina("termo-que-nao-existe-e3"), { rows: [], total: 0 });
  });

  await teste("troca automática com EPIs de ids diferentes (Luva M -> Luva G): só a nova fica em posse", async () => {
    if (!(await posse(3))[EPI.luvaM]) { await entregar(colab(3), [[EPI.luvaM, 1]]); }
    const emPosseAntes = await posse(3);
    verdade(emPosseAntes[EPI.luvaM] === 1 || emPosseAntes[EPI.luvaG] === 1, `posse inicial: ${JSON.stringify(emPosseAntes)}`);
    if (emPosseAntes[EPI.luvaM]) await entregar(colab(3), [[EPI.luvaG, 1]]);
    igual(await posse(3), { [EPI.luvaG]: 1 });
    const h = await ficha(3);
    verdade(h.some((m) => m.tipo === "troca" && m.epi_id === EPI.luvaM), "baixa do EPI anterior ausente no histórico");
    verdade(EPI.luvaM !== EPI.luvaG, "ids iguais");
  });
  await teste("troca nova fica vinculada à entrega e o cancelamento da entrega vinculada segue bloqueado", async () => {
    await entregar(colab(6), [[EPI.luvaM, 1]]); await entregar(colab(6), [[EPI.luvaG, 1]]);
    const nova = (await pagina("930006")).rows.find((r) => r.epi_id === EPI.luvaG);
    verdade(nova.troca_de_movimentacao_id, "vínculo ausente");
    await rejeita(excluir(nova.id), "cancelamento de entrega vinculada");
    igual(await posse(6), { [EPI.luvaG]: 1 });
    igual((await pagina("930006")).total, 2);
  });

  let retificada = "";
  await teste("retificação: só a versão vigente é listada e contabilizada", async () => {
    await entregar(colab(4), [[EPI.capacete, 1]]);
    const orig = (await pagina("930004")).rows[0];
    await editar(orig.id, EPI.capacete, 3, orig.data_movimentacao);
    const p = await pagina("930004");
    igual([p.total, p.rows.length, p.rows[0].quantidade, p.rows[0].retifica_movimentacao_id, p.rows[0].observacao], [1, 1, 3, orig.id, "E3 editada"]);
    verdade(p.rows[0].id !== orig.id, "a original anulada foi listada");
    igual(await posse(4), { [EPI.capacete]: 3 });
    igual(brutas(4), 3); // original + compensação + nova: o histórico bruto continua íntegro
    retificada = p.rows[0].id;
  });
  await teste("várias retificações em sequência (quantidade e depois EPI): sem duplicidade", async () => {
    const d = (await pagina("930004")).rows[0].data_movimentacao;
    await editar(retificada, EPI.capacete, 2, d);
    await editar((await pagina("930004")).rows[0].id, EPI.oculos, 2, d);
    const p = await pagina("930004");
    igual([p.total, p.rows[0].epi_id, p.rows[0].quantidade], [1, EPI.oculos, 2]);
    igual(await posse(4), { [EPI.oculos]: 2 });
    igual(brutas(4), 7);
    igual((await ficha(4)).length, 1);
  });
  await teste("compensação nunca aparece como entrega nem no histórico da ficha", async () => {
    verdade(Number(sql(`SELECT count(*) FROM public.movimentacoes WHERE eh_compensacao AND colaborador_id='${colab(4)}'`)) === 3, "compensações esperadas no bruto");
    const h = await ficha(4);
    verdade(!h.some((m) => m.tipo === "ajuste_entrada"), "compensação no histórico");
    const compIds = sql(`SELECT string_agg(id::text, ',') FROM public.movimentacoes WHERE eh_compensacao`).split(",");
    for (let pg = 0; ; pg++) {
      const p = await pagina("", pg, 25);
      verdade(!p.rows.some((r) => compIds.includes(r.id) || r.tipo !== "entrega"), "compensação listada como entrega");
      if ((pg + 1) * 25 >= p.total) break;
    }
  });

  await teste("cancelamento: a entrega sai da listagem, a posse zera e o estoque volta", async () => {
    const estoque = () => Number(sql(`SELECT estoque_atual FROM public.epis WHERE id='${EPI.bota}'`));
    const e0 = estoque();
    await entregar(colab(5), [[EPI.bota, 2]]);
    const mov = (await pagina("930005")).rows[0];
    igual(await posse(5), { [EPI.bota]: 2 });
    await excluir(mov.id);
    igual(await pagina("930005"), { rows: [], total: 0 });
    igual(await ficha(5), []);
    igual(calcularPosse(await ficha(5)), []);
    igual([brutas(5), estoque()], [2, e0]);
  });
  await teste("total da listagem = entregas vigentes no banco (canceladas e compensações fora)", async () => {
    const vig = Number(sql(`SELECT count(*) FROM public.movimentacoes_vigentes WHERE tipo='entrega'`));
    const bruto = Number(sql(`SELECT count(*) FROM public.movimentacoes WHERE tipo='entrega'`));
    igual((await pagina("")).total, vig);
    verdade(bruto > vig, "o cenário deveria ter entregas anuladas no bruto");
  });
  await teste("posse da tela = posse calculada pelo banco (ach02_saldo_posse), EPI a EPI", async () => {
    for (const n of [1, 2, 3, 4, 5, 6]) {
      const tela = await posse(n);
      for (const epi of Object.values(EPI)) {
        igual(tela[epi] ?? 0, Math.max(0, Number(sql(`SELECT public.ach02_saldo_posse('${colab(n)}','${epi}')`))), `colab ${n} / ${epi}:`);
      }
    }
  });
  await teste("colaboradores diferentes: nenhuma linha de um aparece na ficha do outro", async () => {
    for (const n of [1, 2, 3, 4, 6]) {
      const ids = (await ficha(n)).map((m) => m.id).sort();
      igual(ids, sql(`SELECT string_agg(id::text, ',' ORDER BY id::text) FROM public.movimentacoes_vigentes WHERE colaborador_id='${colab(n)}'`).split(","), `colab ${n}:`);
    }
  });

  await teste("segurança: perfil líder lê, mas não cancela", async () => {
    const lider = cliente(jwt(LIDER));
    igual((await pagina("930002", 0, 25, lider)).total, 3);
    const alvo = (await pagina("930002")).rows[0];
    await rejeita(excluir(alvo.id, lider), "cancelamento por líder");
    igual((await pagina("930002")).total, 3);
  });
  await teste("segurança: usuário sem perfil recebe lista vazia (RLS), sem acesso ao histórico", async () => {
    const semPerfil = cliente(jwt(SEM_PERFIL));
    igual(await pagina("", 0, 25, semPerfil), { rows: [], total: 0 });
    igual(await ficha(2, semPerfil), []);
    pedidos.length = 0; await ficha(2, semPerfil);
    verdade(pedidos.every((p) => p !== `/${FONTE_LEGADA}`), "leitura do histórico bruto");
  });
  await teste("erros: sem sessão ou com token inválido a leitura falha, sem recorrer ao histórico bruto", async () => {
    for (const c of [cliente(), cliente(jwt(ADMIN, "segredo-errado-segredo-errado-segredo-errado"))]) {
      pedidos.length = 0;
      const e = await rejeita(pagina("", 0, 25, c), "leitura sem credencial válida");
      verdade(!["PGRST205", "42P01"].includes(e?.code), `código: ${e?.code}`);
      verdade(pedidos.every((p) => p !== `/${FONTE_LEGADA}`), "leitura do histórico bruto");
    }
  });
  await teste("consultas: uma página de entregas usa uma leitura da visão e uma de responsáveis", async () => {
    pedidos.length = 0; await pagina("");
    igual(pedidos, [`/${FONTE_VIGENTES}`, "/rpc/nomes_responsaveis"]);
  });
}

console.log(`E3 fase ${FASE}: ${ok} aprovados, ${falhas} reprovados`);
process.exit(falhas ? 1 : 0);
