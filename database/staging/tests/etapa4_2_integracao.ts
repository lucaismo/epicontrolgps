// @ts-nocheck -- script de homologação local, executado só por run_etapa4_2.sh com "bun run".
/**
 * Etapa 4.2: Compras, Dashboard (indicadores do motor compartilhado), EPIs e Planejamento por
 * tamanho. Executa, por HTTP real (PostgREST local em socket Unix), as mesmas leituras que
 * compras.tsx e use-epi-metrics.ts fazem e as mesmas funções de cálculo (estoque-calc.ts),
 * e compara com valores calculados diretamente no banco local. Só dados sintéticos.
 * As telas em si não são renderizadas aqui.
 */
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { PostgrestClient } from "@supabase/postgrest-js";
import { fetchEntregasDesde } from "../../../src/lib/consumo";
import { DIA_MS, CONSUMO_ZERO, agregarConsumo, calcLeadTime, calcularLinha } from "../../../src/lib/estoque-calc";
import { FONTE_LEGADA, FONTE_VIGENTES } from "../../../src/lib/movimentacoes-vigentes";

const FASE = process.env.E3_FASE, SOCK = process.env.E3_SOCK, SECRET = process.env.E3_JWT_SECRET;
if (!SOCK?.startsWith("/tmp/epi-c2-pg/") || !SECRET || !["legado", "ledger"].includes(FASE ?? "")) {
  console.error("E4.2: executar somente por run_etapa4_2.sh"); process.exit(1);
}
// Trava: qualquer pedido de rede que não seja o PostgREST local por socket Unix é recusado.
const fetchReal = globalThis.fetch;
globalThis.fetch = ((url: any, init: any) => {
  if (init?.unix !== SOCK || !String(url).startsWith("http://localhost/")) throw new Error(`E4.2: rede bloqueada: ${url}`);
  return fetchReal(url, init);
}) as any;

const ADMIN = "a0000000-0000-0000-0000-000000000001";
const REL = FASE === "ledger" ? FONTE_VIGENTES : FONTE_LEGADA;
const N = FASE === "ledger" ? 2 : 1; // cada fase usa seus próprios EPIs e colaboradores, com os mesmos eventos

const b64 = (x: string | Buffer) => Buffer.from(x).toString("base64url");
function jwt(sub: string) {
  const corpo = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify({ role: "authenticated", sub, exp: Math.floor(Date.now() / 1000) + 3600 }))}`;
  return `${corpo}.${b64(createHmac("sha256", SECRET).update(corpo).digest())}`;
}
const pedidosHttp: string[] = [];
function cliente(token?: string) {
  return new PostgrestClient("http://localhost", {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    fetch: (url, init) => { pedidosHttp.push(new URL(String(url)).pathname); return fetch(url, { ...init, unix: SOCK }); },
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
const canon = (v: any): any => Array.isArray(v) ? v.map(canon)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
function igual(x: unknown, y: unknown, msg = "") {
  if (JSON.stringify(canon(x)) !== JSON.stringify(canon(y))) throw new Error(`${msg} esperado ${JSON.stringify(canon(y))}, obtido ${JSON.stringify(canon(x))}`);
}
function verdade(v: unknown, msg: string) { if (!v) throw new Error(msg); }

// ---- dados sintéticos ----
const colab = (n: number) => `c42${N}0000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const epiId = (n: number) => `d42${N}0000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
//                 nome,                    categoria,    tam,  estoque, mínimo, dias de segurança
const DEF = {
  normal:     ["Capacete E42 Aba",        "Cabeça",      null, 100, 5, 20],
  cancelada:  ["Bota E42 PVC 40",         "Calçados",    "40", 100, 5, 20],
  retificada: ["Oculos E42 Ampla",        "Olhos",       null, 100, 5, 20],
  migraDe:    ["Luva E42 Vaqueta",        "Luvas",       null, 100, 5, 20],
  migraPara:  ["Luva E42 Nitrilica",      "Luvas",       null, 100, 5, 20],
  camisaM:    ["Camisa E42 Brim M",       "Uniformes",   "M",  100, 5, 20],
  camisaG:    ["Camisa E42 Brim G",       "Uniformes",   "G",  100, 5, 20],
  antigo:     ["Mascara E42 PFF2",        "Respiratória", null, 100, 5, 20],
  abaixo:     ["Protetor E42 Plug",       "Auditiva",    null, 50, 50, 20],
  suficiente: ["Colete E42 Refletivo",    "Corpo",       null, 500, 5, 20],
  transito:   ["Calca E42 Brim 42",       "Uniformes",   "42", 10, 2, 10],
  semConsumo: ["Jaqueta E42 Termica",     "Corpo",       null, 4, 10, 20],
} as const;
const CHAVES = Object.keys(DEF) as (keyof typeof DEF)[];
const EPI = Object.fromEntries(CHAVES.map((k, i) => [k, epiId(i + 1)])) as Record<keyof typeof DEF, string>;
const chaveDe = Object.fromEntries(Object.entries(EPI).map(([k, v]) => [v, k]));
const txt = (v: string | null) => v === null ? "NULL" : `'${v}'`;
sql(`INSERT INTO public.colaboradores (id, nome, matricula, funcao, turno) VALUES
  ${Array.from({ length: 12 }, (_, i) => `('${colab(i + 1)}','Sintetico E42 ${N}-${i + 1}','942${N}${String(i + 1).padStart(2, "0")}','Operador','1')`).join(",")};
 INSERT INTO public.epis (id, nome, categoria, tamanho, estoque_atual, estoque_minimo, custo_unitario, dias_seguranca) VALUES
  ${CHAVES.map((k) => `('${EPI[k]}','${DEF[k][0].replace("E42", `E42f${N}`)}',${txt(DEF[k][1])},${txt(DEF[k][2])},${DEF[k][3]},${DEF[k][4]},1,${DEF[k][5]})`).join(",")};
 INSERT INTO public.pedidos_compra (epi_id, quantidade, status, data_prevista) VALUES
  ('${EPI.transito}', 20, 'em_aberto', current_date + 10), ('${EPI.transito}', 5, 'em_aberto', NULL),
  ('${EPI.transito}', 50, 'recebido', current_date - 30), ('${EPI.suficiente}', 7, 'recebido', NULL);`);

const admin = cliente(jwt(ADMIN));
let seq = 0;
const ha = (dias: number) => new Date(Date.now() - dias * DIA_MS + (seq++) * 1000).toISOString();
async function entregar(c: number, itens: [string, number][], dias: number) {
  const { error } = await admin.rpc("registrar_entrega_multipla", {
    p_colaborador_id: colab(c), p_itens: itens.map(([epi_id, quantidade]) => ({ epi_id, quantidade })), p_observacao: "E42", p_data_movimentacao: ha(dias), p_usuario: ADMIN });
  if (error) throw error;
}
const entregaDe = (c: number, epi: string) => sql(`SELECT id::text||'|'||to_char(data_movimentacao AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM public.${REL} WHERE tipo='entrega' AND colaborador_id='${colab(c)}' AND epi_id='${epi}' ORDER BY data_movimentacao DESC, id DESC LIMIT 1`).split("|");
async function editar(c: number, epi: string, novoEpi: string, qtd: number) {
  const [id, d] = entregaDe(c, epi);
  const { error } = await admin.rpc("editar_entrega", { p_mov_id: id, p_epi_id: novoEpi, p_quantidade: qtd, p_data_movimentacao: d, p_observacao: "E42 editada" });
  if (error) throw error;
}
async function cancelar(c: number, epi: string) {
  const { error } = await admin.rpc("excluir_entrega", { p_mov_id: entregaDe(c, epi)[0], p_usuario: ADMIN });
  if (error) throw error;
}

/**
 * Mesmas leituras e a mesma composição de compras.tsx e use-epi-metrics.ts:
 * config -> período sem reposição; entregas de 365 dias -> janelas; pedidos em aberto -> em trânsito;
 * calcularLinha por EPI ativo. EPIs, Dashboard e Planejamento por tamanho usam a linha por EPI (metricaDe).
 */
async function comoOsModulos(c = admin) {
  const desde = new Date(Date.now() - 365 * DIA_MS).toISOString();
  const cfg = await c.from("compras_config").select("*").limit(1).maybeSingle();
  if (cfg.error) throw cfg.error;
  const lead = calcLeadTime(cfg.data?.dia_pedido ?? 20, cfg.data?.dia_recebimento ?? 10);
  const epis = await c.from("epis").select("*").eq("status", "ativo").order("nome");
  if (epis.error) throw epis.error;
  const movs = await fetchEntregasDesde(desde, c);
  const ped = await c.from("pedidos_compra").select("id,epi_id,quantidade,data_pedido,data_prevista,status").order("data_pedido", { ascending: false });
  if (ped.error) throw ped.error;
  const emTransito = new Map<string, number>();
  for (const p of ped.data) { if (p.status !== "em_aberto") continue; emTransito.set(p.epi_id, (emTransito.get(p.epi_id) ?? 0) + Number(p.quantidade ?? 0)); }
  const consumo = agregarConsumo(movs);
  const linhas: Record<string, any> = {};
  for (const e of epis.data) if (chaveDe[e.id]) linhas[chaveDe[e.id]] = { epi: e, ...calcularLinha(e, consumo.get(e.id) ?? CONSUMO_ZERO, emTransito.get(e.id) ?? 0, lead.dias) };
  return { lead, linhas, movs };
}
/** Os mesmos números, calculados só no banco local (float8, mesma ordem de operações). */
function noBanco(rel: string, leadDias: number) {
  const out = sql(`WITH m AS (SELECT epi_id,
      coalesce(sum(quantidade) FILTER (WHERE data_movimentacao >= now() - interval '30 days'),0) d30,
      coalesce(sum(quantidade) FILTER (WHERE data_movimentacao >= now() - interval '90 days'),0) d90,
      sum(quantidade) d365
    FROM public.${rel} WHERE tipo='entrega' AND data_movimentacao >= now() - interval '365 days' GROUP BY 1),
   t AS (SELECT epi_id, sum(quantidade) q FROM public.pedidos_compra WHERE status='em_aberto' GROUP BY 1),
   b AS (SELECT e.id, coalesce(m.d30,0) d30, coalesce(m.d90,0) d90, coalesce(m.d365,0) d365, e.estoque_atual, coalesce(t.q,0) transito, coalesce(e.dias_seguranca,0) seg,
      CASE WHEN coalesce(m.d90,0) > 0 THEN m.d90::float8/90 WHEN coalesce(m.d30,0) > 0 THEN m.d30::float8/30 ELSE coalesce(m.d365,0)::float8/365 END diario
    FROM public.epis e LEFT JOIN m ON m.epi_id=e.id LEFT JOIN t ON t.epi_id=e.id WHERE e.id::text LIKE 'd42${N}0000%')
   SELECT json_object_agg(id, json_build_object('d30',d30,'d90',d90,'d365',d365,'estoque',estoque_atual,'transito',transito,'disponivel',estoque_atual+transito,
     'sugerido', greatest(0, ceil(diario*${leadDias} + diario*seg - (estoque_atual+transito))),
     'minimoCalc', CASE WHEN diario > 0 THEN ceil(diario*(${leadDias}+7)) END)) FROM b`);
  return Object.fromEntries(Object.entries(JSON.parse(out)).map(([k, v]) => [chaveDe[k], v]));
}
const resumo = (l: any) => ({ d30: l.c.d30, d90: l.c.d90, d365: l.c.d365, estoque: l.epi.estoque_atual, transito: l.transito, disponivel: l.disponivel, sugerido: l.sugerido, minimoCalc: l.minimoCalc });
const mapa = (linhas: Record<string, any>, f: (l: any) => any) => Object.fromEntries(CHAVES.map((k) => [k, f(linhas[k])]));

// ---- os mesmos eventos nas duas fases ----
await teste("cenário: entregas, cancelamento, retificações, troca automática e pedidos gravados pelas RPCs reais", async () => {
  await entregar(1, [[EPI.normal, 20]], 200); await entregar(1, [[EPI.normal, 12]], 60); await entregar(2, [[EPI.normal, 6]], 10);
  await entregar(3, [[EPI.cancelada, 3]], 20); await entregar(4, [[EPI.cancelada, 9]], 15); await cancelar(4, EPI.cancelada);
  await entregar(5, [[EPI.retificada, 2]], 25); await editar(5, EPI.retificada, EPI.retificada, 8);
  await entregar(6, [[EPI.migraDe, 4]], 12); await editar(6, EPI.migraDe, EPI.migraDe, 5); await editar(6, EPI.migraDe, EPI.migraPara, 5);
  await entregar(7, [[EPI.camisaM, 1]], 40); await entregar(7, [[EPI.camisaG, 1]], 5);
  await entregar(8, [[EPI.antigo, 30]], 200);
  await entregar(9, [[EPI.abaixo, 45]], 10);
  await entregar(10, [[EPI.suficiente, 9]], 10);
  await entregar(11, [[EPI.transito, 9]], 10);
});

const r = await comoOsModulos();
const L = r.linhas, lead = r.lead;

await teste("fonte: o consumo dos módulos vem da " + (FASE === "ledger" ? "visão vigente" : "tabela atual (reserva, a visão não existe)"), async () => {
  pedidosHttp.length = 0; await comoOsModulos();
  verdade(pedidosHttp.includes(`/${REL}`), `pedidos: ${pedidosHttp}`);
  if (FASE === "ledger") verdade(!pedidosHttp.includes(`/${FONTE_LEGADA}`), "a tabela bruta foi consultada com o ledger ativo");
  else igual(sql(`SELECT to_regclass('public.${FONTE_VIGENTES}') IS NULL`), "t");
});
await teste("1 consumo normal e 6 períodos distintos: janelas de 30, 90 e 365 dias", () => {
  igual([L.normal.c.d30, L.normal.c.d90, L.normal.c.d365], [6, 18, 38]);
  igual(L.normal.diario, 18 / 90);
  igual([L.antigo.c.d30, L.antigo.c.d90, L.antigo.c.d365, L.antigo.diario], [0, 0, 30, 30 / 365], "só consumo antigo:");
});
await teste("2 entrega cancelada não entra no consumo, na cobertura nem na sugestão", () => {
  igual([L.cancelada.c.d30, L.cancelada.c.d90, L.cancelada.c.d365], [3, 3, 3]);
  igual(L.cancelada.epi.estoque_atual, 97, "estoque devolvido pelo cancelamento:");
});
await teste("3 entrega retificada conta só a versão vigente; trocar o EPI migra o consumo", () => {
  igual([L.retificada.c.d90, L.retificada.epi.estoque_atual], [8, 92]);
  igual([L.migraDe.c.d365, L.migraDe.epi.estoque_atual, L.migraPara.c.d90, L.migraPara.epi.estoque_atual], [0, 100, 5, 95]);
});
await teste("5 e 10 troca automática entre tamanhos (EPIs de ids diferentes): cada tamanho conta a sua entrega, uma vez", () => {
  igual([L.camisaM.c.d365, L.camisaM.c.d30, L.camisaG.c.d365, L.camisaG.c.d30], [1, 0, 1, 1]);
  igual(sql(`SELECT count(*) FROM public.${REL} WHERE colaborador_id='${colab(7)}' AND tipo='troca' AND epi_id='${EPI.camisaM}'`), "1", "baixa do tamanho anterior:");
  igual(r.movs.filter((m) => m.epi_id === EPI.camisaM || m.epi_id === EPI.camisaG).length, 2, "linhas de consumo dos dois tamanhos:");
});
await teste("7 estoque abaixo do mínimo: nível crítico, prioridade alta e compra sugerida", () => {
  const l = L.abaixo;
  igual([l.epi.estoque_atual, l.c.d90, l.diario], [5, 45, 0.5]);
  igual([l.nivel, l.prioridade], ["critico", "alta"]);
  igual(l.sugerido, Math.ceil(0.5 * lead.dias + 0.5 * 20 - 5));
  verdade(l.sugerido > 0 && l.minimoEfetivo === Math.ceil(0.5 * (lead.dias + 7)) && l.ruptura instanceof Date, "sugestão, mínimo ou ruptura");
});
await teste("8 estoque suficiente: nível normal, prioridade baixa, sem compra; pedido recebido não é trânsito", () => {
  const l = L.suficiente;
  igual([l.epi.estoque_atual, l.transito, l.sugerido, l.nivel, l.prioridade], [491, 0, 0, "normal", "baixa"]);
});
await teste("9 sugestão de compra usa o consumo vigente e desconta só pedidos em aberto", () => {
  const l = L.transito;
  igual([l.epi.estoque_atual, l.transito, l.disponivel, l.c.d90, l.diasSeg], [1, 25, 26, 9, 10]);
  igual(l.sugerido, Math.max(0, Math.ceil(0.1 * lead.dias + 0.1 * 10 - 26)));
  igual(L.cancelada.sugerido, Math.max(0, Math.ceil((3 / 90) * lead.dias + (3 / 90) * 20 - 97)), "sugestão do EPI com entrega cancelada:");
});
await teste("sem consumo registrado: mínimo cadastrado como referência, nenhuma compra inventada", () => {
  const l = L.semConsumo;
  igual([l.diario, l.sugerido, l.minimoCalc, l.minimoEfetivo, l.nivel, l.ruptura, l.cobertura], [0, 0, null, 10, "critico", null, null]); // Infinity vira null no JSON
  verdade(l.cobertura === Infinity, "cobertura sem consumo deveria ser infinita");
});
await teste("lead time e datas: período sem reposição = espera até o pedido + prazo, com pedido antes do recebimento", () => {
  verdade(lead.dias === lead.diasAtePedido + lead.diasEntrega && lead.diasAtePedido >= 0 && lead.diasEntrega >= 1, JSON.stringify(lead));
  verdade(lead.recebimento.getTime() > lead.pedido.getTime(), "recebimento antes do pedido");
  const hoje = new Date(); hoje.setHours(0, 0, 0, 0);
  verdade(lead.pedido.getTime() >= hoje.getTime(), "dia de pedido no passado");
});
await teste("módulos = banco: janelas, estoque, trânsito, disponível, sugestão e mínimo calculados direto no banco local", () => {
  igual(mapa(L, resumo), noBanco(REL, lead.dias));
});
await teste("estoque físico coerente: saldo inicial menos as entregas vigentes (EPIs sem pedido recebido)", () => {
  for (const k of CHAVES) igual(L[k].epi.estoque_atual, DEF[k][3] - L[k].c.d365, `${k}:`);
});
if (FASE === "ledger") {
  await teste("4 compensações existem no histórico bruto e não viram consumo; pelo bruto os números seriam maiores", () => {
    const comp = Number(sql(`SELECT count(*) FROM public.movimentacoes WHERE eh_compensacao AND epi_id::text LIKE 'd42${N}0000%'`));
    verdade(comp >= 4, `compensações no bruto: ${comp}`);
    igual(sql(`SELECT count(*) FROM public.${FONTE_VIGENTES} WHERE eh_compensacao`), "0");
    const bruto = noBanco(FONTE_LEGADA, lead.dias);
    igual([bruto.cancelada.d90, bruto.retificada.d90, bruto.migraDe.d90, bruto.migraPara.d90], [12, 10, 9, 5], "consumo pelo histórico bruto:");
    igual([L.cancelada.c.d90, L.retificada.c.d90, L.migraDe.c.d90, L.migraPara.c.d90], [3, 8, 0, 5], "consumo usado pelos módulos:");
  });
}
await teste("erros: sem sessão o cálculo falha; não vira consumo zero nem leitura de reserva", async () => {
  pedidosHttp.length = 0;
  let erro: any = null;
  try { await fetchEntregasDesde(new Date(Date.now() - 365 * DIA_MS).toISOString(), cliente()); } catch (e) { erro = e; }
  verdade(erro && !["PGRST205", "42P01"].includes(erro.code), `código: ${JSON.stringify(erro)}`);
  if (FASE === "ledger") igual(pedidosHttp, [`/${FONTE_VIGENTES}`]);
});

// Resultado por EPI para a comparação entre as duas fases (sem datas nem ids).
writeFileSync(`/tmp/epi-c2-pg/e42_${FASE}.json`, JSON.stringify(mapa(L, (l) => ({
  ...resumo(l), diario: l.diario, mensal: l.mensal, cobertura: Number.isFinite(l.cobertura) ? l.cobertura : "sem consumo",
  estoqueSeg: l.estoqueSeg, prioridade: l.prioridade, minimoEfetivo: l.minimoEfetivo, nivel: l.nivel, temRuptura: l.ruptura !== null,
})), null, 1));
console.log(`E4.2 fase ${FASE}: ${ok} aprovados, ${falhas} reprovados`);
process.exit(falhas ? 1 : 0);
