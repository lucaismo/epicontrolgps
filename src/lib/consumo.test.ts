// @ts-nocheck -- executado com "bun test" (tipos de bun:test não instalados)
import { describe, expect, test } from "bun:test";
import { fetchEntregasDesde } from "./consumo";
import { FONTE_LEGADA, FONTE_VIGENTES } from "./movimentacoes-vigentes";

type Linha = { id: string; epi_id: string; quantidade: number; tipo: string; data_movimentacao: string };
let seq = 0;
const linha = (epi_id: string, quantidade: number, data: string, tipo = "entrega"): Linha =>
  ({ id: `m${String(++seq).padStart(6, "0")}`, epi_id, quantidade, tipo, data_movimentacao: data });

/**
 * Cliente em memória que aplica de verdade eq/gte/order/range sobre as linhas de cada relação.
 * `relacoes[rel]` pode ser a lista de linhas ou um erro ({ error }).
 */
function clienteMemoria(relacoes: Record<string, Linha[] | { error: any }>, opcoes: { repetirNaPagina2?: boolean } = {}) {
  const chamadas: string[] = [];
  const from = (rel: string) => {
    chamadas.push(rel);
    const filtros: ((l: Linha) => boolean)[] = [];
    const ordem: [string, boolean][] = [];
    let faixa: [number, number] = [0, Infinity];
    const q: any = {
      select: () => q,
      eq: (c: string, v: any) => { filtros.push((l) => l[c] === v); return q; },
      gte: (c: string, v: any) => { filtros.push((l) => Date.parse(l[c]) >= Date.parse(v)); return q; },
      order: (c: string, o: { ascending: boolean }) => { ordem.push([c, o.ascending]); return q; },
      range: (a: number, b: number) => { faixa = [a, b]; return q; },
      then: (ok: any, falha: any) => {
        const fonte = relacoes[rel];
        if (!fonte) return Promise.resolve({ data: null, error: { code: "PGRST205", message: "relação não encontrada" } }).then(ok, falha);
        if (!Array.isArray(fonte)) return Promise.resolve({ data: null, error: fonte.error }).then(ok, falha);
        const dados = fonte.filter((l) => filtros.every((f) => f(l))).sort((x, y) => {
          for (const [c, asc] of ordem) { const d = x[c] < y[c] ? -1 : x[c] > y[c] ? 1 : 0; if (d) return asc ? d : -d; }
          return 0;
        });
        // Simula uma linha que reaparece na página seguinte (inserção concorrente entre páginas).
        const ini = opcoes.repetirNaPagina2 && faixa[0] > 0 ? faixa[0] - 1 : faixa[0];
        return Promise.resolve({ data: dados.slice(ini, faixa[1] + 1), error: null }).then(ok, falha);
      },
    };
    return q;
  };
  return { chamadas, from, rpc: async () => ({ data: [], error: null }) };
}
const porEpi = (rows: { epi_id: string; quantidade: number | null }[]) => {
  const m: Record<string, number> = {};
  for (const r of rows) m[r.epi_id] = (m[r.epi_id] ?? 0) + Number(r.quantidade ?? 0);
  return m;
};
const JAN = "2026-01-01T00:00:00.000Z";

describe("fetchEntregasDesde (consumo = entregas vigentes)", () => {
  test("entrega normal é contabilizada uma única vez, com o contrato de colunas preservado", async () => {
    const c = clienteMemoria({ [FONTE_VIGENTES]: [linha("capacete", 2, "2026-02-01T10:00:00Z")] });
    const r = await fetchEntregasDesde(JAN, c);
    expect(r).toEqual([{ epi_id: "capacete", quantidade: 2, tipo: "entrega", data_movimentacao: "2026-02-01T10:00:00Z" }]);
    expect(c.chamadas).toEqual([FONTE_VIGENTES]);
  });
  test("múltiplas entregas válidas somam por EPI", async () => {
    const c = clienteMemoria({ [FONTE_VIGENTES]: [
      linha("bota", 1, "2026-02-01T10:00:00Z"), linha("bota", 2, "2026-03-01T10:00:00Z"), linha("oculos", 4, "2026-03-01T10:00:00Z")] });
    expect(porEpi(await fetchEntregasDesde(JAN, c))).toEqual({ bota: 3, oculos: 4 });
  });
  test("o que a visão não devolve (cancelada, original retificada) não entra; a tabela não é consultada", async () => {
    const vigente = linha("capacete", 3, "2026-02-01T10:00:00Z");
    const original = linha("capacete", 1, "2026-02-01T10:00:00Z"), cancelada = linha("bota", 2, "2026-02-02T10:00:00Z");
    const c = clienteMemoria({ [FONTE_VIGENTES]: [vigente], [FONTE_LEGADA]: [original, vigente, cancelada] });
    expect(porEpi(await fetchEntregasDesde(JAN, c))).toEqual({ capacete: 3 });
    expect(c.chamadas).toEqual([FONTE_VIGENTES]);
  });
  test("só o tipo entrega é consumo: troca, devolução, ajuste e entrada de estoque ficam de fora", async () => {
    const d = "2026-02-01T10:00:00Z";
    const c = clienteMemoria({ [FONTE_VIGENTES]: [
      linha("luva-m", 1, d), linha("luva-m", 1, d, "troca"), linha("luva-g", 1, d), linha("luva-g", 1, d, "devolucao_normal"),
      linha("luva-g", 5, d, "ajuste_entrada"), linha("luva-g", 2, d, "ajuste_saida"), linha("luva-g", 9, d, "entrada_estoque")] });
    const r = await fetchEntregasDesde(JAN, c);
    expect(porEpi(r)).toEqual({ "luva-m": 1, "luva-g": 1 });
    expect(r.every((x) => x.tipo === "entrega")).toBe(true);
  });
  test("filtro por período: só entregas a partir da data informada (limite incluído)", async () => {
    const c = clienteMemoria({ [FONTE_VIGENTES]: [
      linha("a", 1, "2025-12-31T23:59:59Z"), linha("a", 2, JAN), linha("a", 4, "2026-06-01T00:00:00Z")] });
    expect(porEpi(await fetchEntregasDesde(JAN, c))).toEqual({ a: 6 });
    expect(porEpi(await fetchEntregasDesde("2026-06-01T00:00:00Z", c))).toEqual({ a: 4 });
  });
  test("período sem movimentações devolve lista vazia, sem erro", async () => {
    const c = clienteMemoria({ [FONTE_VIGENTES]: [linha("a", 1, "2025-01-01T00:00:00Z")] });
    expect(await fetchEntregasDesde(JAN, c)).toEqual([]);
    expect(await fetchEntregasDesde(JAN, clienteMemoria({ [FONTE_VIGENTES]: [] }))).toEqual([]);
  });
  test("resultado independe da ordem em que as linhas estão guardadas", async () => {
    const linhas = [linha("a", 1, "2026-03-01T00:00:00Z"), linha("b", 2, "2026-02-01T00:00:00Z"), linha("a", 3, "2026-02-01T00:00:00Z"), linha("c", 4, "2026-04-01T00:00:00Z")];
    const direto = await fetchEntregasDesde(JAN, clienteMemoria({ [FONTE_VIGENTES]: linhas }));
    const invertido = await fetchEntregasDesde(JAN, clienteMemoria({ [FONTE_VIGENTES]: [...linhas].reverse() }));
    expect(invertido).toEqual(direto);
    expect(direto.map((r) => r.data_movimentacao)).toEqual([...direto.map((r) => r.data_movimentacao)].sort());
  });
  test("paginação: mais de 1000 entregas são lidas por inteiro, cada uma uma vez", async () => {
    const linhas = Array.from({ length: 2345 }, (_, i) => linha("a", 1, new Date(Date.parse(JAN) + i * 1000).toISOString()));
    const c = clienteMemoria({ [FONTE_VIGENTES]: linhas });
    const r = await fetchEntregasDesde(JAN, c);
    expect(r.length).toBe(2345);
    expect(c.chamadas).toEqual([FONTE_VIGENTES, FONTE_VIGENTES, FONTE_VIGENTES]);
  });
  test("uma linha que reaparece entre páginas não é contada duas vezes", async () => {
    const linhas = Array.from({ length: 1500 }, (_, i) => linha("a", 1, new Date(Date.parse(JAN) + i * 1000).toISOString()));
    const r = await fetchEntregasDesde(JAN, clienteMemoria({ [FONTE_VIGENTES]: linhas }, { repetirNaPagina2: true }));
    expect(porEpi(r)).toEqual({ a: 1500 });
  });
  test("reserva: sem a visão (PGRST205 ou 42P01), lê a tabela atual e não volta a consultar a visão", async () => {
    for (const code of ["PGRST205", "42P01"]) {
      const c = clienteMemoria({ [FONTE_VIGENTES]: { error: { code } }, [FONTE_LEGADA]: [linha("a", 2, "2026-02-01T00:00:00Z"), linha("a", 1, "2026-02-01T00:00:00Z", "troca")] });
      expect(porEpi(await fetchEntregasDesde(JAN, c))).toEqual({ a: 2 });
      expect(c.chamadas).toEqual([FONTE_VIGENTES, FONTE_LEGADA]);
      await fetchEntregasDesde(JAN, c);
      expect(c.chamadas.slice(2)).toEqual([FONTE_LEGADA]);
    }
  });
  test("permissão, autenticação e conexão: o erro é propagado, sem reserva e sem lista vazia", async () => {
    for (const error of [{ code: "42501", message: "permission denied" }, { code: "PGRST301", message: "JWT expired" }, { message: "TypeError: Failed to fetch" }]) {
      const c = clienteMemoria({ [FONTE_VIGENTES]: { error }, [FONTE_LEGADA]: [linha("a", 9, "2026-02-01T00:00:00Z")] });
      await expect(fetchEntregasDesde(JAN, c)).rejects.toEqual(error);
      expect(c.chamadas).toEqual([FONTE_VIGENTES]);
    }
  });
  test("erro na tabela de reserva também é propagado", async () => {
    const error = { code: "42501", message: "permission denied" };
    const c = clienteMemoria({ [FONTE_VIGENTES]: { error: { code: "PGRST205" } }, [FONTE_LEGADA]: { error } });
    await expect(fetchEntregasDesde(JAN, c)).rejects.toEqual(error);
  });
});
