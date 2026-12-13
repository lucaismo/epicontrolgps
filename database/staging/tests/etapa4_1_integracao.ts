// @ts-nocheck -- script de homologação local, executado só por run_etapa4_1.sh com "bun run".
/**
 * Etapa 4.1: exercita o serviço de consumo (fetchEntregasDesde) por HTTP real (PostgREST local
 * em socket Unix) contra o cluster descartável. Só dados sintéticos.
 */
import { createHmac } from "node:crypto";
import { PostgrestClient } from "@supabase/postgrest-js";
import { fetchEntregasDesde } from "../../../src/lib/consumo";
import { FONTE_LEGADA, FONTE_VIGENTES, consultarVigentes } from "../../../src/lib/movimentacoes-vigentes";

const FASE = process.env.E3_FASE, SOCK = process.env.E3_SOCK, SECRET = process.env.E3_JWT_SECRET;
if (!SOCK?.startsWith("/tmp/epi-c2-pg/") || !SECRET || !["legado", "ledger"].includes(FASE ?? "")) {
  console.error("E4.1: executar somente por run_etapa4_1.sh"); process.exit(1);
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
const colab = (n: number) => `c4100000-0000-0000-0000-00000000000${n}`;
const EPI = {
  luvaM: "d4100000-0000-0000-0000-000000000001", luvaG: "d4100000-0000-0000-0000-000000000002",
  capacete: "d4100000-0000-0000-0000-000000000003", bota: "d4100000-0000-0000-0000-000000000004",
  oculos: "d4100000-0000-0000-0000-000000000005",
};
const MEUS = new Set(Object.values(EPI));
sql(`INSERT INTO public.colaboradores (id, nome, matricula, funcao, turno) VALUES
  ('${colab(1)}','Sintetico E41 Um','941001','Operador','1'), ('${colab(2)}','Sintetico E41 Dois','941002','Operador','2'),
  ('${colab(3)}','Sintetico E41 Tres','941003','Operador','3'), ('${colab(4)}','Sintetico E41 Quatro','941004','Operador','1'),
  ('${colab(5)}','Sintetico E41 Cinco','941005','Operador','2')
  ON CONFLICT (id) DO NOTHING;
 INSERT INTO public.epis (id, nome, categoria, tamanho, estoque_atual, estoque_minimo, custo_unitario) VALUES
  ('${EPI.luvaM}','Luva E41 Nitrilica M','Luvas','M',100,0,1), ('${EPI.luvaG}','Luva E41 Nitrilica G','Luvas','G',100,0,1),
  ('${EPI.capacete}','Capacete E41 Aba Frontal','Cabeça',NULL,100,0,1), ('${EPI.bota}','Bota E41 PVC 40','Calçados','40',100,0,1),
  ('${EPI.oculos}','Oculos E41 Ampla Visao','Olhos',NULL,100,0,1) ON CONFLICT (id) DO NOTHING;`);

const admin = cliente(jwt(ADMIN));
const INICIO = "2026-06-01T12:00:00.000Z";
let relogio = Date.parse(INICIO);
const agora = () => new Date((relogio += 60_000)).toISOString();
async function entregar(c: string, itens: [string, number][], quando = agora()) {
  const { error } = await admin.rpc("registrar_entrega_multipla", {
    p_colaborador_id: c, p_itens: itens.map(([epi_id, quantidade]) => ({ epi_id, quantidade })), p_observacao: "E41", p_data_movimentacao: quando, p_usuario: ADMIN });
  if (error) throw error;
  return quando;
}
async function editar(movId: string, epiId: string, qtd: number, quando: string) {
  const { error } = await admin.rpc("editar_entrega", { p_mov_id: movId, p_epi_id: epiId, p_quantidade: qtd, p_data_movimentacao: quando, p_observacao: "E41 editada" });
  if (error) throw error;
}
async function excluir(movId: string) {
  const { error } = await admin.rpc("excluir_entrega", { p_mov_id: movId, p_usuario: ADMIN });
  if (error) throw error;
}
// Consumo por EPI sintético, somado como a tela de Consumo mensal soma (quantidade por epi_id).
async function consumo(desde = INICIO, c = admin) {
  const m: Record<string, number> = {};
  for (const r of await fetchEntregasDesde(desde, c)) if (MEUS.has(r.epi_id)) m[r.epi_id] = (m[r.epi_id] ?? 0) + Number(r.quantidade ?? 0);
  return m;
}
const nome = Object.fromEntries(Object.entries(EPI).map(([k, v]) => [v, k]));
const porNome = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [nome[k], v]));
const noBanco = (rel: string, desde = INICIO) => {
  const out = sql(`SELECT coalesce(string_agg(epi_id::text||'='||q::text, ',' ORDER BY epi_id::text),'') FROM (SELECT epi_id, sum(quantidade) q FROM public.${rel} WHERE tipo='entrega' AND data_movimentacao >= '${desde}' AND epi_id::text LIKE 'd4100000%' GROUP BY 1) s`);
  return Object.fromEntries(out ? out.split(",").map((p) => { const [k, v] = p.split("="); return [k, Number(v)]; }) : []);
};
const entregaDe = (n: number, epi: string) => sql(`SELECT id::text||'|'||to_char(data_movimentacao AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM public.${FASE === "ledger" ? FONTE_VIGENTES : FONTE_LEGADA} WHERE tipo='entrega' AND colaborador_id='${colab(n)}' AND epi_id='${epi}' ORDER BY data_movimentacao DESC, id DESC LIMIT 1`).split("|");

if (FASE === "legado") {
  await teste("reserva: sem a visão, o banco responde relação inexistente e o consumo lê a tabela atual", async () => {
    const r = await admin.from(FONTE_VIGENTES).select("id").limit(1);
    verdade(r.error && ["PGRST205", "42P01"].includes(r.error.code), `código inesperado: ${JSON.stringify(r.error)}`);
    igual(await consumo(), {});
    igual((await consultarVigentes(admin, (q) => q.select("id").limit(1))).fonte, FONTE_LEGADA);
  });
  await teste("reserva: entregas normais e múltiplas contam uma vez (operação atual preservada)", async () => {
    await entregar(colab(1), [[EPI.capacete, 2]]);
    await entregar(colab(2), [[EPI.capacete, 1], [EPI.bota, 3]]);
    igual(porNome(await consumo()), { capacete: 3, bota: 3 });
    igual(await consumo(), noBanco(FONTE_LEGADA));
  });
  await teste("reserva: troca automática (Luva M -> Luva G) conta as duas entregas e não conta a baixa", async () => {
    await entregar(colab(3), [[EPI.luvaM, 1]]); await entregar(colab(3), [[EPI.luvaG, 1]]);
    const c = porNome(await consumo());
    igual([c.luvaM, c.luvaG], [1, 1]);
  });
  await teste("reserva: depois da detecção, a visão não é consultada de novo nesta sessão", async () => {
    pedidos.length = 0; await consumo();
    igual(pedidos, [`/${FONTE_LEGADA}`]);
  });
  await teste("reserva: sem sessão a leitura falha, sem lista vazia", async () => {
    const e = await rejeita(fetchEntregasDesde(INICIO, cliente()), "leitura sem sessão");
    verdade(e?.code && !["PGRST205", "42P01"].includes(e.code), `código: ${JSON.stringify(e)}`);
  });
} else {
  const base = await consumo(); // o que a fase anterior deixou (mesma base, agora lida pela visão)
  const mais = (m: Record<string, number>) => { const o = { ...base }; for (const [k, v] of Object.entries(m)) o[k] = (o[k] ?? 0) + v; return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== 0)); };
  let esperado = base;

  await teste("visão: o consumo é lido da visão vigente, numa única consulta, sem tocar a tabela", async () => {
    pedidos.length = 0; await consumo();
    igual(pedidos, [`/${FONTE_VIGENTES}`]);
    igual(base, noBanco(FONTE_VIGENTES));
  });
  await teste("entrega normal contabilizada uma única vez", async () => {
    await entregar(colab(1), [[EPI.oculos, 2]]);
    esperado = mais({ [EPI.oculos]: 2 });
    igual(await consumo(), esperado);
  });
  await teste("múltiplas entregas válidas (mesma operação, mesma data) somam por EPI", async () => {
    await entregar(colab(2), [[EPI.oculos, 1], [EPI.bota, 2], [EPI.capacete, 1]]);
    esperado = { ...esperado }; for (const [k, v] of [[EPI.oculos, 1], [EPI.bota, 2], [EPI.capacete, 1]] as const) esperado[k] = (esperado[k] ?? 0) + v;
    igual(await consumo(), esperado);
  });
  await teste("entrega cancelada não é contabilizada; o histórico bruto a preserva", async () => {
    await entregar(colab(5), [[EPI.bota, 4]]);
    igual((await consumo())[EPI.bota], esperado[EPI.bota] + 4);
    await excluir(entregaDe(5, EPI.bota)[0]);
    igual(await consumo(), esperado);
    verdade(Number(sql(`SELECT count(*) FROM public.movimentacoes WHERE colaborador_id='${colab(5)}' AND tipo='entrega'`)) === 1, "entrega cancelada deveria permanecer no bruto");
  });
  await teste("retificação de quantidade: só a versão vigente conta (sem duplicidade)", async () => {
    await entregar(colab(4), [[EPI.capacete, 1]]);
    const [id, d] = entregaDe(4, EPI.capacete);
    await editar(id, EPI.capacete, 3, d);
    esperado = { ...esperado, [EPI.capacete]: (esperado[EPI.capacete] ?? 0) + 3 };
    igual(await consumo(), esperado);
  });
  await teste("retificações em sequência, trocando o EPI: o consumo migra para o EPI vigente", async () => {
    const [id, d] = entregaDe(4, EPI.capacete);
    await editar(id, EPI.capacete, 2, d);
    await editar(entregaDe(4, EPI.capacete)[0], EPI.oculos, 2, d);
    esperado = { ...esperado, [EPI.capacete]: esperado[EPI.capacete] - 3, [EPI.oculos]: (esperado[EPI.oculos] ?? 0) + 2 };
    igual(await consumo(), esperado);
  });
  await teste("compensações existem no bruto e nunca entram no consumo", async () => {
    const comp = Number(sql(`SELECT count(*) FROM public.movimentacoes WHERE eh_compensacao AND epi_id::text LIKE 'd4100000%'`));
    verdade(comp >= 4, `compensações no bruto: ${comp}`);
    const ids = new Set(sql(`SELECT string_agg(id::text, ',') FROM public.movimentacoes WHERE eh_compensacao OR id IN (SELECT movimentacao_id FROM public.movimentacoes_cancelamentos)`).split(","));
    const r = await consultarVigentes(admin, (q) => q.select("id,tipo").eq("tipo", "entrega").gte("data_movimentacao", INICIO));
    verdade(!r.data.some((m) => ids.has(m.id)), "linha anulada ou compensação devolvida como entrega");
    igual(await consumo(), esperado);
  });
  await teste("troca automática entre EPIs de ids diferentes: duas entregas contam, a baixa do anterior não", async () => {
    await entregar(colab(1), [[EPI.luvaM, 1]]); await entregar(colab(1), [[EPI.luvaG, 1]]);
    esperado = { ...esperado, [EPI.luvaM]: (esperado[EPI.luvaM] ?? 0) + 1, [EPI.luvaG]: (esperado[EPI.luvaG] ?? 0) + 1 };
    igual(await consumo(), esperado);
    igual(sql(`SELECT count(*) FROM public.movimentacoes n JOIN public.movimentacoes t ON t.id=n.troca_de_movimentacao_id WHERE n.colaborador_id='${colab(1)}' AND n.epi_id='${EPI.luvaG}' AND t.tipo='troca' AND t.epi_id='${EPI.luvaM}'`), "1", "vínculo troca->entrega:");
  });
  await teste("consumo do serviço = soma das entregas vigentes no banco; o bruto é maior", async () => {
    igual(await consumo(), noBanco(FONTE_VIGENTES));
    const bruto = noBanco(FONTE_LEGADA);
    verdade(Object.values(bruto).reduce((a, b) => a + b, 0) > Object.values(esperado).reduce((a, b) => a + b, 0), "o cenário deveria ter entregas anuladas no bruto");
  });
  await teste("cada movimentação uma única vez e nenhuma quantidade negativa", async () => {
    const r = await consultarVigentes(admin, (q) => q.select("id").eq("tipo", "entrega").gte("data_movimentacao", INICIO));
    const todas = await fetchEntregasDesde(INICIO, admin);
    igual(todas.length, new Set(r.data.map((m) => m.id)).size);
    verdade(todas.every((m) => m.tipo === "entrega" && Number(m.quantidade) > 0), "tipo ou quantidade inválidos");
    igual(Object.keys(todas[0]).sort(), ["data_movimentacao", "epi_id", "quantidade", "tipo"]);
  });
  await teste("filtro por período: só entregas a partir da data; período sem movimentações devolve vazio", async () => {
    const corte = agora();
    igual(await consumo(corte), {});
    const quando = await entregar(colab(2), [[EPI.bota, 1]]);
    igual(await consumo(corte), { [EPI.bota]: 1 });
    igual(await consumo(quando), { [EPI.bota]: 1 }); // limite incluído
    igual(await fetchEntregasDesde("2099-01-01T00:00:00.000Z", admin), []);
    igual(await consumo(corte), noBanco(FONTE_VIGENTES, corte));
  });
  await teste("segurança: líder lê o mesmo consumo; usuário sem perfil recebe vazio (RLS), sem reserva", async () => {
    igual(await consumo(INICIO, cliente(jwt(LIDER))), await consumo());
    const semPerfil = cliente(jwt(SEM_PERFIL));
    pedidos.length = 0;
    igual(await fetchEntregasDesde(INICIO, semPerfil), []);
    igual(pedidos, [`/${FONTE_VIGENTES}`]);
  });
  await teste("erros: sem sessão ou com token inválido o serviço falha, sem lista vazia e sem ler a tabela", async () => {
    for (const c of [cliente(), cliente(jwt(ADMIN, "segredo-errado-segredo-errado-segredo-errado"))]) {
      pedidos.length = 0;
      const e = await rejeita(fetchEntregasDesde(INICIO, c), "leitura sem credencial válida");
      verdade(!["PGRST205", "42P01"].includes(e?.code), `código: ${e?.code}`);
      igual(pedidos, [`/${FONTE_VIGENTES}`]);
    }
  });
}

console.log(`E4.1 fase ${FASE}: ${ok} aprovados, ${falhas} reprovados`);
process.exit(falhas ? 1 : 0);
