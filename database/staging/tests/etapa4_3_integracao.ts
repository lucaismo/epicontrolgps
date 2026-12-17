// @ts-nocheck -- script de homologação local, executado só por run_etapa4_3.sh com "bun run".
/**
 * Etapa 4.3: Dashboard (consultas próprias), Relatórios e MCP. Executa, por HTTP real
 * (PostgREST local em socket Unix), as mesmas funções de leitura que as telas e a consulta MCP
 * usam, grava os eventos pelas RPCs reais e compara com valores calculados à mão a partir dos
 * eventos. Só dados sintéticos. As telas em si não são renderizadas aqui.
 */
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { PostgrestClient } from "@supabase/postgrest-js";
import { fetchEntregasDesde } from "../../../src/lib/consumo";
import { ENTRADA_TIPOS, SAIDA_TIPOS, montarEvolucao, reconstruirSaldo } from "../../../src/lib/evolucao-estoque";
import {
  FONTE_LEGADA, FONTE_VIGENTES, buscarEvolucaoEstoque, buscarMovimentacoesPeriodo, listarMovimentacoesRecentes,
} from "../../../src/lib/movimentacoes-vigentes";

const FASE = process.env.E3_FASE, SOCK = process.env.E3_SOCK, SECRET = process.env.E3_JWT_SECRET;
if (!SOCK?.startsWith("/tmp/epi-c2-pg/") || !SECRET || !["legado", "ledger"].includes(FASE ?? "")) {
  console.error("E4.3: executar somente por run_etapa4_3.sh"); process.exit(1);
}
// Trava: qualquer pedido de rede que não seja o PostgREST local por socket Unix é recusado.
const fetchReal = globalThis.fetch;
globalThis.fetch = ((url: any, init: any) => {
  if (init?.unix !== SOCK || !String(url).startsWith("http://localhost/")) throw new Error(`E4.3: rede bloqueada: ${url}`);
  return fetchReal(url, init);
}) as any;

const ADMIN = "a0000000-0000-0000-0000-000000000001";
const LEDGER = FASE === "ledger";
const REL = LEDGER ? FONTE_VIGENTES : FONTE_LEGADA;
const N = LEDGER ? 2 : 1; // cada fase usa seus próprios EPIs e colaboradores, com os mesmos eventos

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

// ---- período: M = mês corrente; M1 e M2 = um e dois meses antes ----
const agora = new Date();
const ANO = agora.getFullYear(), MES = agora.getMonth();
const inicioMes = (k: number) => new Date(ANO, MES - k, 1, 0, 0, 0).toISOString();
const periodo = (k: number) => ({ inicio: inicioMes(k), fim: inicioMes(k - 1) });
let seq = 0;
const noMes = (k: number) => k === 0 ? new Date(Date.now() - 120_000 + (seq++) * 1000).toISOString()
  : new Date(ANO, MES - k, 10, 12, 0, seq++).toISOString();

// ---- dados sintéticos ----
const colab = (n: number) => `c43${N}0000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
const PREFIXO = `d43${N}0000`;
const epiId = (n: number) => `${PREFIXO}-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`;
//            nome,                 categoria,   tamanho, custo
const DEF = {
  normal:     ["Capacete E43 Aba",  "Cabeça",    null, 2],
  cancelada:  ["Bota E43 PVC 40",   "Calçados",  "40", 3],
  retificada: ["Oculos E43 Ampla",  "Olhos",     null, 5],
  camisaM:    ["Camisa E43 Brim M", "Uniformes", "M",  7],
  camisaG:    ["Camisa E43 Brim G", "Uniformes", "G",  11],
  entrada:    ["Colete E43 Refletivo", "Corpo",  null, 13],
} as const;
const CHAVES = Object.keys(DEF) as (keyof typeof DEF)[];
const EPI = Object.fromEntries(CHAVES.map((k, i) => [k, epiId(i + 1)])) as Record<keyof typeof DEF, string>;
const chaveDe = Object.fromEntries(Object.entries(EPI).map(([k, v]) => [v, k]));
const txt = (v: string | null) => v === null ? "NULL" : `'${v}'`;
sql(`INSERT INTO public.colaboradores (id, nome, matricula, funcao, turno) VALUES
  ${Array.from({ length: 6 }, (_, i) => `('${colab(i + 1)}','Sintetico E43 ${N}-${i + 1}','943${N}${String(i + 1).padStart(2, "0")}','Operador','1')`).join(",")};
 INSERT INTO public.epis (id, nome, categoria, tamanho, estoque_atual, estoque_minimo, custo_unitario, dias_seguranca) VALUES
  ${CHAVES.map((k) => `('${EPI[k]}','${DEF[k][0].replace("E43", `E43f${N}`)}',${txt(DEF[k][1])},${txt(DEF[k][2])},100,5,${DEF[k][3]},20)`).join(",")};`);

const admin = cliente(jwt(ADMIN));
async function entregar(c: number, epi: string, quantidade: number, k: number) {
  const { error } = await admin.rpc("registrar_entrega_multipla", {
    p_colaborador_id: colab(c), p_itens: [{ epi_id: epi, quantidade }], p_observacao: "E43", p_data_movimentacao: noMes(k), p_usuario: ADMIN });
  if (error) throw error;
}
const entregaDe = (c: number, epi: string) => sql(`SELECT id::text||'|'||to_char(data_movimentacao AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM public.${REL} WHERE tipo='entrega' AND colaborador_id='${colab(c)}' AND epi_id='${epi}' ORDER BY data_movimentacao DESC, id DESC LIMIT 1`).split("|");
async function editar(c: number, epi: string, qtd: number) {
  const [id, d] = entregaDe(c, epi);
  const { error } = await admin.rpc("editar_entrega", { p_mov_id: id, p_epi_id: epi, p_quantidade: qtd, p_data_movimentacao: d, p_observacao: "E43 editada" });
  if (error) throw error;
  return id;
}
async function cancelar(c: number, epi: string) {
  const id = entregaDe(c, epi)[0];
  const { error } = await admin.rpc("excluir_entrega", { p_mov_id: id, p_usuario: ADMIN });
  if (error) throw error;
  return id;
}

// ---- as mesmas leituras e composições das telas ----
const COLS_DASH = "id,tipo,quantidade,epi_id,colaborador_id,data_movimentacao,epis(nome,categoria,custo_unitario),colaboradores(nome,matricula,turno)";
const COLS_REL = "*, epis(nome,categoria,codigo_produto,custo_unitario), colaboradores(nome,matricula,funcao)";
const meus = (linhas: any[]) => linhas.filter((m) => String(m.epi_id).startsWith(PREFIXO));
/** Mesmas reduções de periodoStats em dashboard.tsx, restritas aos EPIs sintéticos desta fase. */
function indicadores(movs: any[]) {
  const entregas = movs.filter((m) => m.tipo === "entrega");
  const porCat: Record<string, number> = {};
  entregas.forEach((m) => { const c = m.epis?.categoria ?? "Sem categoria"; porCat[c] = (porCat[c] ?? 0) + m.quantidade; });
  const porEpi: Record<string, { entradas: number; saidas: number }> = {};
  movs.forEach((m) => {
    const cur = porEpi[chaveDe[m.epi_id]] ?? { entradas: 0, saidas: 0 };
    if (ENTRADA_TIPOS.has(m.tipo)) cur.entradas += m.quantidade; else if (SAIDA_TIPOS.has(m.tipo)) cur.saidas += m.quantidade;
    porEpi[chaveDe[m.epi_id]] = cur;
  });
  const porColab: Record<string, { entregas: number; itens: number; devolucoes: number }> = {};
  movs.filter((m) => m.colaborador_id).forEach((m) => {
    const k = m.colaboradores?.nome ?? "?";
    const cur = porColab[k] ?? { entregas: 0, itens: 0, devolucoes: 0 };
    if (m.tipo === "entrega") { cur.entregas += 1; cur.itens += m.quantidade; } else cur.devolucoes += 1;
    porColab[k] = cur;
  });
  return {
    totalEntregas: entregas.reduce((s, m) => s + m.quantidade, 0),
    custo: entregas.reduce((s, m) => s + m.quantidade * Number(m.epis?.custo_unitario ?? 0), 0),
    totalMovs: movs.length, porCat, porEpi, porColab,
  };
}
const dashboard = async (k: number, c = admin) => indicadores(meus(await buscarMovimentacoesPeriodo(c, { ...periodo(k), colunas: COLS_DASH })));
const relatorio = async (k: number, c = admin) => meus(await buscarMovimentacoesPeriodo(c, { ...periodo(k), colunas: COLS_REL, recentesPrimeiro: true }));
/** Evolução do Dashboard para o mês corrente (todo o banco local, como a tela faz). */
async function evolucao() {
  const { vigentes, fisicas } = await buscarEvolucaoEstoque(admin, new Date(ANO, MES - 5, 1, 0, 0, 0).toISOString());
  const total = Number(sql("SELECT coalesce(sum(estoque_atual),0) FROM public.epis WHERE status='ativo'"));
  const bruta = montarEvolucao(vigentes, fisicas, ANO, MES);
  return { vigentes, fisicas, total, bruta, saldos: reconstruirSaldo(bruta, total).map((b) => b.saldo), soVigentes: reconstruirSaldo(montarEvolucao(vigentes, vigentes, ANO, MES), total).map((b) => b.saldo) };
}
const delta = (depois: number[], antes: number[]) => depois.map((v, i) => v - antes[i]);

const antes = await evolucao();
const ids: Record<string, string> = {};

await teste("cenário: entregas, cancelamento, retificação, troca automática e entrada gravados pelas RPCs reais", async () => {
  await entregar(1, EPI.normal, 4, 2); await entregar(1, EPI.normal, 6, 0);
  await entregar(2, EPI.cancelada, 3, 1); await entregar(3, EPI.cancelada, 9, 1); ids.cancelada = await cancelar(3, EPI.cancelada);
  await entregar(4, EPI.retificada, 2, 1); ids.original = await editar(4, EPI.retificada, 8);
  await entregar(5, EPI.camisaM, 1, 2); await entregar(5, EPI.camisaG, 1, 0);
  const { error } = await admin.rpc("registrar_entrada_estoque", { p_epi_id: EPI.entrada, p_quantidade: 30, p_motivo: "E43", p_observacao: "", p_usuario: ADMIN });
  if (error) throw error;
});
const depois = await evolucao();
const D1 = await dashboard(1), D0 = await dashboard(0), D2 = await dashboard(2);

await teste("fonte: Dashboard e Relatórios leem a " + (LEDGER ? "visão vigente; só a evolução lê também a tabela, para o saldo físico" : "tabela atual (reserva, a visão não existe)"), async () => {
  pedidosHttp.length = 0; await dashboard(0); await relatorio(0);
  verdade(pedidosHttp.includes(`/${REL}`), `pedidos: ${pedidosHttp}`);
  if (LEDGER) verdade(!pedidosHttp.includes(`/${FONTE_LEGADA}`), "a tabela bruta foi consultada pelos indicadores com o ledger ativo");
  else igual(sql(`SELECT to_regclass('public.${FONTE_VIGENTES}') IS NULL`), "t");
  pedidosHttp.length = 0; await evolucao();
  igual([...new Set(pedidosHttp)].sort(), LEDGER ? [`/${FONTE_LEGADA}`, `/${FONTE_VIGENTES}`] : [`/${FONTE_LEGADA}`, `/${FONTE_VIGENTES}`]);
});
await teste("1 entregas normais: quantidade, custo e categoria do período", () => {
  igual([D2.totalEntregas, D2.custo, D2.porCat], [5, 4 * 2 + 1 * 7, { "Cabeça": 4, Uniformes: 1 }]);
  igual([D0.totalEntregas, D0.custo, D0.porCat], [7, 6 * 2 + 1 * 11, { "Cabeça": 6, Uniformes: 1 }]);
});
await teste("2 e 3 cancelada e original retificada não contam: entregas, custo e categoria só com as vigentes", () => {
  igual([D1.totalEntregas, D1.custo, D1.porCat, D1.totalMovs], [11, 3 * 3 + 8 * 5, { "Calçados": 3, Olhos: 8 }, 2]);
  igual(D1.porColab, { [`Sintetico E43 ${N}-2`]: { entregas: 1, itens: 3, devolucoes: 0 }, [`Sintetico E43 ${N}-4`]: { entregas: 1, itens: 8, devolucoes: 0 } }, "ranking por colaborador:");
});
await teste("4 compensações não viram entrada nos rankings nem movimentação do período", () => {
  igual(D0.porEpi, { normal: { entradas: 0, saidas: 6 }, camisaG: { entradas: 0, saidas: 1 }, camisaM: { entradas: 0, saidas: 0 }, entrada: { entradas: 30, saidas: 0 } });
  igual(D0.totalMovs, 4);
});
await teste("5 troca automática: a baixa do tamanho anterior aparece uma vez e não é entrega", () => {
  igual(D0.porColab[`Sintetico E43 ${N}-5`], { entregas: 1, itens: 1, devolucoes: 1 });
  igual(sql(`SELECT count(*) FROM public.${REL} WHERE colaborador_id='${colab(5)}' AND tipo='troca' AND epi_id='${EPI.camisaM}'`), "1");
});
await teste("7 evolução: entradas e saídas de cada mês só com as vigentes", () => {
  const b = (r: typeof depois, campo: "entradas" | "saidas") => r.bruta.buckets.map((x) => x[campo]);
  igual(delta(b(depois, "saidas"), b(antes, "saidas")), [0, 0, 0, 5, 11, 7], "saídas:");
  igual(delta(b(depois, "entradas"), b(antes, "entradas")), [0, 0, 0, 0, 0, 30], "entradas:");
});
await teste("6 reconstrução do estoque físico: saldo de cada mês " + (LEDGER ? "com a entrega cancelada, a original e as compensações nas datas reais" : "igual ao de antes (o histórico atual não guarda o que foi excluído)"), () => {
  igual(depois.total - antes.total, 7, "estoque total:");
  igual(Number(sql(`SELECT sum(estoque_atual) FROM public.epis WHERE id::text LIKE '${PREFIXO}%'`)), 607, "estoque dos EPIs sintéticos:");
  // Fim de M2: −5. Fim de M1 com ledger: −5 −3 −9 −2 −8 = −27 (cancelamento e retificação só devolvem o estoque em M).
  igual(delta(depois.saldos, antes.saldos), LEDGER ? [0, 0, 0, -5, -27, 7] : [0, 0, 0, -5, -16, 7]);
  verdade(depois.saldos.every((v) => v > 0), "saldo zerado pelo limite inferior; o teste não distingue os meses");
});
if (LEDGER) {
  await teste("6 preservar as compensações é necessário: só com as vigentes o saldo do mês da entrega cancelada sairia errado", () => {
    igual(delta(depois.soVigentes, antes.soVigentes), [0, 0, 0, -5, -16, 7]);
    const comp = depois.fisicas.length - depois.vigentes.length;
    verdade(comp >= 4, `linhas a mais no histórico físico: ${comp}`);
    igual(sql(`SELECT count(*)||'|'||sum(quantidade) FROM public.movimentacoes WHERE eh_compensacao AND epi_id::text LIKE '${PREFIXO}%'`), "2|11", "compensações gravadas:");
    igual(Number(sql(`SELECT sum(CASE WHEN tipo IN ('entrada_estoque','ajuste_entrada','devolucao_normal') THEN quantidade WHEN tipo IN ('entrega','ajuste_saida') THEN -quantidade ELSE 0 END) FROM public.movimentacoes WHERE epi_id::text LIKE '${PREFIXO}%'`)), 7, "histórico físico completo x estoque:");
  });
  await teste("pelo histórico bruto os indicadores estariam inflados (o defeito corrigido)", async () => {
    const bruto = async (k: number) => indicadores(meus((await admin.from(FONTE_LEGADA).select(COLS_DASH).gte("data_movimentacao", periodo(k).inicio).lt("data_movimentacao", periodo(k).fim)).data));
    const b1 = await bruto(1), b0 = await bruto(0);
    igual([b1.totalEntregas, b1.custo, b1.totalMovs], [22, 12 * 3 + 10 * 5, 4]);
    igual([b0.porEpi.cancelada, b0.porEpi.retificada, b0.totalMovs], [{ entradas: 9, saidas: 0 }, { entradas: 2, saidas: 0 }, 6]);
  });
}
const R1 = await relatorio(1), R0 = await relatorio(0);
await teste("8 relatório de movimentações: uma linha por movimentação vigente, sem cancelada, sem duplicidade de retificação", () => {
  igual(R1.map((m) => [chaveDe[m.epi_id], m.tipo, m.quantidade]).sort(), [["cancelada", "entrega", 3], ["retificada", "entrega", 8]]);
  igual(new Set([...R1, ...R0].map((m) => m.id)).size, R1.length + R0.length, "ids repetidos:");
  verdade(!R1.some((m) => m.id === ids.cancelada), "a entrega cancelada está no relatório");
  if (LEDGER) verdade(!R1.some((m) => m.id === ids.original) && R1.some((m) => m.retifica_movimentacao_id === ids.original), "original retificada no relatório ou nova versão ausente");
  igual(R0.map((m) => [chaveDe[m.epi_id], m.tipo, m.quantidade]).sort(), [["camisaG", "entrega", 1], ["camisaM", "troca", 1], ["entrada", "entrada_estoque", 30], ["normal", "entrega", 6]]);
  if (LEDGER) verdade([...R1, ...R0].every((m) => m.eh_compensacao === false), "compensação no relatório");
});
await teste("8 relatório: colunas exportadas, dados do EPI e do colaborador e ordem da mais recente para a mais antiga", async () => {
  const m = R1.find((x) => x.epi_id === EPI.retificada);
  igual([m.epis.nome, m.epis.categoria, m.epis.custo_unitario, m.colaboradores.nome, m.colaboradores.funcao, m.observacao, m.usuario_responsavel],
    [`Oculos E43f${N} Ampla`, "Olhos", 5, `Sintetico E43 ${N}-4`, "Operador", "E43 editada", ADMIN]);
  const todas = await buscarMovimentacoesPeriodo(admin, { ...periodo(0), colunas: COLS_REL, recentesPrimeiro: true });
  verdade(todas.every((x, i) => i === 0 || todas[i - 1].data_movimentacao >= x.data_movimentacao), "ordem do relatório");
  const nomes = await admin.rpc("nomes_responsaveis", { p_ids: [ADMIN] });
  verdade(!nomes.error && nomes.data.length === 1, `responsável: ${JSON.stringify(nomes.error)}`);
});
const mcp = async (args: any, c = admin) => (await listarMovimentacoesRecentes(c, args)).filter((m) => String(m.epis?.nome).includes(`E43f${N}`));
const M_ENT = await mcp({ tipo: "entrega", since: inicioMes(2), limit: 200 });
const M_AJ = await mcp({ tipo: "ajuste_entrada", since: inicioMes(2), limit: 200 });
await teste("9 MCP: entregas vigentes, sem a cancelada nem a original; estornos não aparecem como ajuste", () => {
  igual(M_ENT.map((m) => m.quantidade).sort((a, b) => a - b), [1, 1, 3, 4, 6, 8]);
  verdade(!M_ENT.some((m) => m.id === ids.cancelada), "entrega cancelada na consulta MCP");
  igual(M_AJ, []);
  igual(Object.keys(M_ENT[0]).sort(), ["colaboradores", "data_movimentacao", "epis", "id", "motivo", "observacao", "quantidade", "tipo"]);
});
await teste("9 MCP: limite, ordem da mais recente para a mais antiga e filtro de data", async () => {
  const dois = await listarMovimentacoesRecentes(admin, { limit: 2 });
  igual(dois.length, 2);
  const todas = await listarMovimentacoesRecentes(admin, { since: inicioMes(0), limit: 200 });
  verdade(todas.length > 0 && todas.every((x, i) => x.data_movimentacao >= inicioMes(0) && (i === 0 || todas[i - 1].data_movimentacao >= x.data_movimentacao)), "ordem ou filtro");
  igual((await listarMovimentacoesRecentes(admin, {})).length <= 25, true, "limite padrão:");
});
await teste("9 MCP: sem sessão a consulta falha (permissões do usuário preservadas); não recorre à tabela", async () => {
  pedidosHttp.length = 0;
  let erro: any = null;
  try { await listarMovimentacoesRecentes(cliente(), {}); } catch (e) { erro = e; }
  verdade(erro && !["PGRST205", "42P01"].includes(erro.code), `código: ${JSON.stringify(erro)}`);
  if (LEDGER) igual(pedidosHttp, [`/${FONTE_VIGENTES}`]);
});
await teste("10 falha de leitura: Dashboard, Relatórios e consumo propagam o erro; nada vira zero", async () => {
  for (const f of [
    () => buscarMovimentacoesPeriodo(cliente(), { ...periodo(0), colunas: COLS_DASH }),
    () => buscarEvolucaoEstoque(cliente(), inicioMes(5)),
    () => fetchEntregasDesde(inicioMes(5), cliente()),
  ]) {
    let erro: any = null;
    try { await f(); } catch (e) { erro = e; }
    verdade(erro && !["PGRST205", "42P01"].includes(erro.code), `código: ${JSON.stringify(erro)}`);
  }
});

// Resultado para a comparação entre as duas fases (sem datas nem ids). O saldo físico fica de fora:
// com o ledger ele passa a refletir o que o banco atual apaga.
const b = (r: typeof depois, campo: "entradas" | "saidas") => r.bruta.buckets.map((x) => x[campo]);
const semFase = (v: any) => JSON.parse(JSON.stringify(v).replaceAll(`E43 ${N}-`, "E43 ").replaceAll(`E43f${N}`, "E43"));
writeFileSync(`/tmp/epi-c2-pg/e43_${FASE}.json`, JSON.stringify(semFase({
  dashboardM2: D2, dashboardM1: D1, dashboardM0: D0,
  evolucaoSaidas: delta(b(depois, "saidas"), b(antes, "saidas")), evolucaoEntradas: delta(b(depois, "entradas"), b(antes, "entradas")),
  estoqueTotal: depois.total - antes.total,
  relatorioM1: R1.map((m) => [m.epis.nome, m.tipo, m.quantidade, m.colaboradores?.nome ?? null]).sort(),
  relatorioM0: R0.map((m) => [m.epis.nome, m.tipo, m.quantidade, m.colaboradores?.nome ?? null]).sort(),
  mcpEntregas: M_ENT.map((m) => [m.epis.nome, m.quantidade, m.colaboradores?.nome ?? null]).sort(), mcpAjustes: M_AJ.length,
}), null, 1));
console.log(`E4.3 fase ${FASE}: ${ok} aprovados, ${falhas} reprovados`);
process.exit(falhas ? 1 : 0);
