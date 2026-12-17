// @ts-nocheck -- executado com "bun test" (tipos de bun:test não instalados)
import { describe, expect, test } from "bun:test";
import { montarEvolucao, reconstruirSaldo } from "./evolucao-estoque";
import {
  FONTE_LEGADA, FONTE_VIGENTES, buscarEvolucaoEstoque, buscarMovimentacoesPeriodo, listarMovimentacoesRecentes,
} from "./movimentacoes-vigentes";

let seq = 0;
const mov = (tipo: string, quantidade: number, data: string, extra: Record<string, unknown> = {}) =>
  ({ id: `m${String(++seq).padStart(5, "0")}`, tipo, quantidade, data_movimentacao: data, ...extra });
// Datas no meio do mês e do dia: o mês é o mesmo em qualquer fuso.
const d = (ano: number, mes: number, dia = 15) => new Date(ano, mes, dia, 12, 0, 0).toISOString();

/** Cliente em memória que aplica eq/gte/lt/order/range/limit; `relacoes[rel]` é a lista de linhas ou { error }. */
function clienteMemoria(relacoes: Record<string, any[] | { error: any }>) {
  const chamadas: string[] = [];
  const from = (rel: string) => {
    chamadas.push(rel);
    const filtros: ((l: any) => boolean)[] = [];
    const ordem: [string, boolean][] = [];
    let faixa: [number, number] = [0, Infinity];
    const q: any = {
      select: () => q,
      eq: (c: string, v: any) => { filtros.push((l) => l[c] === v); return q; },
      gte: (c: string, v: any) => { filtros.push((l) => Date.parse(l[c]) >= Date.parse(v)); return q; },
      lt: (c: string, v: any) => { filtros.push((l) => Date.parse(l[c]) < Date.parse(v)); return q; },
      order: (c: string, o: { ascending: boolean }) => { ordem.push([c, o.ascending]); return q; },
      range: (a: number, b: number) => { faixa = [a, b]; return q; },
      limit: (n: number) => { faixa = [0, n - 1]; return q; },
      then: (ok: any, falha: any) => {
        const fonte = relacoes[rel];
        if (!fonte) return Promise.resolve({ data: null, error: { code: "PGRST205", message: "relação não encontrada" } }).then(ok, falha);
        if (!Array.isArray(fonte)) return Promise.resolve({ data: null, error: fonte.error }).then(ok, falha);
        const dados = fonte.filter((l) => filtros.every((f) => f(l))).sort((x, y) => {
          for (const [c, asc] of ordem) { const r = x[c] < y[c] ? -1 : x[c] > y[c] ? 1 : 0; if (r) return asc ? r : -r; }
          return 0;
        });
        return Promise.resolve({ data: dados.slice(faixa[0], faixa[1] + 1), error: null }).then(ok, falha);
      },
    };
    return q;
  };
  return { chamadas, from, rpc: async () => ({ data: [], error: null }) };
}

// Período selecionado: junho/2026. Entrega de 9 em maio, cancelada em junho (compensação em junho).
const entregaOk = mov("entrega", 3, d(2026, 4));
const entregaCancelada = mov("entrega", 9, d(2026, 4));
const compensacao = mov("ajuste_entrada", 9, d(2026, 5), { eh_compensacao: true });
const entrada = mov("entrada_estoque", 30, d(2026, 5));
const entregaJunho = mov("entrega", 6, d(2026, 5));
const depois = mov("entrega", 4, d(2026, 6)); // julho: depois do período
const VIGENTES = [entregaOk, entrada, entregaJunho, depois];
const FISICAS = [entregaOk, entregaCancelada, compensacao, entrada, entregaJunho, depois];
const mesDe = (r: { buckets: any[] }, rotulo: string) => r.buckets.find((b) => b.label === rotulo);

describe("evolução do estoque (barras vigentes, saldo físico)", () => {
  test("entrega cancelada não é saída e a compensação não é entrada", () => {
    const r = montarEvolucao(VIGENTES, FISICAS, 2026, 5);
    expect([mesDe(r, "Mai/26").saidas, mesDe(r, "Mai/26").entradas]).toEqual([3, 0]);
    expect([mesDe(r, "Jun/26").saidas, mesDe(r, "Jun/26").entradas]).toEqual([6, 30]);
  });
  test("o saldo físico usa a entrega cancelada e a compensação nas datas em que ocorreram", () => {
    const r = montarEvolucao(VIGENTES, FISICAS, 2026, 5);
    expect([mesDe(r, "Mai/26").liquido, mesDe(r, "Jun/26").liquido, r.liquidoPosterior]).toEqual([-12, 33, -4]);
    // Estoque inicial 100: fim de maio 88 (a cancelada ainda estava fora), fim de junho 121, hoje 117.
    const saldos = reconstruirSaldo(r, 117);
    expect(saldos.map((b) => b.saldo)).toEqual([100, 100, 100, 100, 88, 121]);
  });
  test("ler só as vigentes para o saldo daria um valor errado no mês da entrega cancelada", () => {
    const errado = reconstruirSaldo(montarEvolucao(VIGENTES, VIGENTES, 2026, 5), 117);
    expect(errado[4].saldo).toBe(97);
  });
  test("sem ledger as duas listas são a mesma e o resultado é o de antes", () => {
    const r = montarEvolucao(VIGENTES, VIGENTES, 2026, 5);
    for (const b of r.buckets) expect(b.liquido).toBe(b.entradas - b.saidas);
    expect(reconstruirSaldo(r, 117).map((b) => b.saldo)).toEqual([100, 100, 100, 100, 97, 121]);
  });
  test("troca e demais destinos do EPI anterior não movem estoque; devolução normal entra", () => {
    const linhas = [mov("troca", 1, d(2026, 5)), mov("descarte", 1, d(2026, 5)), mov("devolucao_normal", 2, d(2026, 5)), mov("ajuste_saida", 5, d(2026, 5))];
    const r = montarEvolucao(linhas, linhas, 2026, 5);
    expect([mesDe(r, "Jun/26").entradas, mesDe(r, "Jun/26").saidas, mesDe(r, "Jun/26").liquido]).toEqual([2, 5, -3]);
  });
  test("seis meses terminando no período, atravessando a virada do ano; o saldo nunca fica negativo", () => {
    const r = montarEvolucao([], [mov("entrega", 50, d(2026, 0))], 2026, 1);
    expect(r.buckets.map((b) => b.label)).toEqual(["Set/25", "Out/25", "Nov/25", "Dez/25", "Jan/26", "Fev/26"]);
    expect(reconstruirSaldo(r, 10).map((b) => b.saldo)).toEqual([60, 60, 60, 60, 10, 10]);
    expect(reconstruirSaldo(undefined, 10)).toEqual([]);
  });
});

describe("leituras do Dashboard, Relatórios e MCP", () => {
  test("evolução com ledger: barras pela visão e saldo pela tabela completa", async () => {
    const c = clienteMemoria({ [FONTE_VIGENTES]: VIGENTES, [FONTE_LEGADA]: FISICAS });
    const r = await buscarEvolucaoEstoque(c, d(2026, 0));
    expect(r.vigentes.map((m) => m.id)).toEqual(VIGENTES.map((m) => m.id));
    expect(r.fisicas.map((m) => m.id)).toEqual(FISICAS.map((m) => m.id).sort((a, b) => {
      const x = FISICAS.find((m) => m.id === a), y = FISICAS.find((m) => m.id === b);
      return x.data_movimentacao < y.data_movimentacao ? -1 : x.data_movimentacao > y.data_movimentacao ? 1 : a < b ? -1 : 1;
    }));
    expect(c.chamadas).toEqual([FONTE_VIGENTES, FONTE_LEGADA]);
  });
  test("evolução sem ledger: a tabela é lida uma vez e serve aos dois papéis", async () => {
    const c = clienteMemoria({ [FONTE_LEGADA]: VIGENTES });
    const r = await buscarEvolucaoEstoque(c, d(2026, 0));
    expect(r.fisicas).toBe(r.vigentes);
    expect(c.chamadas).toEqual([FONTE_VIGENTES, FONTE_LEGADA]);
  });
  test("falha na leitura física é propagada, não vira saldo calculado só com as vigentes", async () => {
    const c = clienteMemoria({ [FONTE_VIGENTES]: VIGENTES, [FONTE_LEGADA]: { error: { code: "42501", message: "permission denied" } } });
    await expect(buscarEvolucaoEstoque(c, d(2026, 0))).rejects.toMatchObject({ code: "42501" });
  });
  test("período: limites [início, fim), sem repetição, e ordem pedida", async () => {
    const c = clienteMemoria({ [FONTE_VIGENTES]: VIGENTES });
    const args = { inicio: new Date(2026, 5, 1).toISOString(), fim: new Date(2026, 6, 1).toISOString(), colunas: "id" };
    const r = await buscarMovimentacoesPeriodo(c, args);
    expect(r.map((m) => m.id)).toEqual([entrada.id, entregaJunho.id]);
    const inv = await buscarMovimentacoesPeriodo(c, { ...args, recentesPrimeiro: true });
    expect(new Set(inv.map((m) => m.id))).toEqual(new Set(r.map((m) => m.id)));
    expect(c.chamadas.every((x) => x === FONTE_VIGENTES)).toBe(true);
  });
  test("período com mais de 1000 linhas: todas as páginas, cada movimentação uma vez", async () => {
    const muitas = Array.from({ length: 2300 }, () => mov("entrega", 1, d(2026, 5)));
    const c = clienteMemoria({ [FONTE_VIGENTES]: muitas });
    const r = await buscarMovimentacoesPeriodo(c, { inicio: new Date(2026, 5, 1).toISOString(), fim: new Date(2026, 6, 1).toISOString(), colunas: "id" });
    expect(r.length).toBe(2300);
    expect(new Set(r.map((m) => m.id)).size).toBe(2300);
  });
  test("período: erro que não é ausência da visão é propagado e a tabela não é lida", async () => {
    const c = clienteMemoria({ [FONTE_VIGENTES]: { error: { code: "42501", message: "permission denied" } }, [FONTE_LEGADA]: FISICAS });
    await expect(buscarMovimentacoesPeriodo(c, { inicio: d(2026, 0), fim: d(2026, 11), colunas: "id" })).rejects.toMatchObject({ code: "42501" });
    expect(c.chamadas).toEqual([FONTE_VIGENTES]);
  });
  test("MCP: mais recentes primeiro, com limite, tipo e data mínima; compensação não aparece", async () => {
    const c = clienteMemoria({ [FONTE_VIGENTES]: VIGENTES, [FONTE_LEGADA]: FISICAS });
    const todas = await listarMovimentacoesRecentes(c, {});
    expect(todas.map((m) => m.id)).toEqual([depois.id, entregaJunho.id, entrada.id, entregaOk.id]);
    expect((await listarMovimentacoesRecentes(c, { limit: 2 })).map((m) => m.id)).toEqual([depois.id, entregaJunho.id]);
    expect((await listarMovimentacoesRecentes(c, { tipo: "entrega", since: d(2026, 5, 1) })).map((m) => m.id)).toEqual([depois.id, entregaJunho.id]);
    expect(await listarMovimentacoesRecentes(c, { tipo: "ajuste_entrada" })).toEqual([]);
    expect(c.chamadas.every((x) => x === FONTE_VIGENTES)).toBe(true);
  });
  test("MCP: sem a visão lê a tabela atual; erro de permissão é propagado", async () => {
    const legado = clienteMemoria({ [FONTE_LEGADA]: VIGENTES });
    expect((await listarMovimentacoesRecentes(legado, { limit: 1 })).map((m) => m.id)).toEqual([depois.id]);
    const negado = clienteMemoria({ [FONTE_VIGENTES]: { error: { code: "42501", message: "permission denied" } } });
    await expect(listarMovimentacoesRecentes(negado, {})).rejects.toMatchObject({ code: "42501" });
  });
});
