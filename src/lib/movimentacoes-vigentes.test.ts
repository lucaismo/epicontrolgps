// @ts-nocheck -- executado com "bun test" (tipos de bun:test não instalados)
import { describe, expect, test } from "bun:test";
import {
  FONTE_LEGADA, FONTE_VIGENTES, buscarEntregasPagina, buscarMovimentacoesColaborador,
  calcularPosse, consultarVigentes, relacaoAusente,
} from "./movimentacoes-vigentes";

const mov = (tipo: string, epi_id: string, quantidade: number, data = "2026-01-01T10:00:00Z") =>
  ({ tipo, epi_id, quantidade, data_movimentacao: data, epis: { nome: epi_id } });
const saldos = (movs: any[]) => Object.fromEntries(calcularPosse(movs).map((p) => [p.epi_id, p.saldo]));

describe("calcularPosse (somente movimentações vigentes)", () => {
  test("entrega válida aumenta a posse pela quantidade", () => {
    expect(saldos([mov("entrega", "capacete", 2)])).toEqual({ capacete: 2 });
  });
  test("várias entregas do mesmo EPI somam; EPIs diferentes não se misturam", () => {
    expect(saldos([mov("entrega", "bota", 1), mov("entrega", "bota", 2), mov("entrega", "oculos", 1)])).toEqual({ bota: 3, oculos: 1 });
  });
  test("troca automática retira o EPI anterior e mantém o novo, mesmo com ids diferentes", () => {
    const movs = [mov("entrega", "luva-m", 1), mov("troca", "luva-m", 1, "2026-02-01T10:00:00Z"), mov("entrega", "luva-g", 1, "2026-02-01T10:00:00Z")];
    expect(saldos(movs)).toEqual({ "luva-g": 1 });
  });
  test("cada tipo de saída reduz a posse", () => {
    for (const tipo of ["troca", "devolucao_normal", "avariado", "descarte", "perda", "roubo"]) {
      expect(saldos([mov("entrega", "x", 3), mov(tipo, "x", 1)])).toEqual({ x: 2 });
    }
  });
  test("ajustes e entradas de estoque não contam como posse", () => {
    expect(saldos([mov("ajuste_entrada", "x", 5), mov("ajuste_saida", "x", 1), mov("entrada_estoque", "x", 9)])).toEqual({});
  });
  test("sem movimentações vigentes a posse é vazia; saldo zerado some da lista", () => {
    expect(calcularPosse([])).toEqual([]);
    expect(calcularPosse([mov("entrega", "x", 1), mov("devolucao_normal", "x", 1)])).toEqual([]);
  });
  test("ordena pela entrega mais recente e informa a data dela", () => {
    const r = calcularPosse([mov("entrega", "a", 1, "2026-01-01T00:00:00Z"), mov("entrega", "b", 1, "2026-03-01T00:00:00Z")]);
    expect(r.map((p) => p.epi_id)).toEqual(["b", "a"]);
    expect(r[0].ultima).toBe("2026-03-01T00:00:00Z");
  });
});

/** Cliente falso: registra as relações consultadas e responde conforme `respostas`. */
function clienteFalso(respostas: Record<string, { data?: any[]; error?: any; count?: number }>) {
  const chamadas: string[] = [];
  const consulta = (rel: string) => {
    const q: any = { then: (ok: any) => Promise.resolve({ data: null, error: null, count: null, ...respostas[rel] }).then(ok) };
    for (const m of ["select", "eq", "or", "order", "range", "ilike"]) q[m] = () => q;
    return q;
  };
  return {
    chamadas,
    from: (rel: string) => { chamadas.push(rel); return consulta(rel); },
    rpc: async () => ({ data: [{ id: "u1", nome: "Fulana" }], error: null }),
  };
}
const exec = (q: any) => q.select("*");

describe("consultarVigentes", () => {
  test("usa a visão vigente quando ela existe", async () => {
    const c = clienteFalso({ [FONTE_VIGENTES]: { data: [{ id: 1 }], count: 1 } });
    expect(await consultarVigentes(c, exec)).toEqual({ data: [{ id: 1 }], count: 1, fonte: FONTE_VIGENTES });
    expect(c.chamadas).toEqual([FONTE_VIGENTES]);
  });
  test("sem a visão no banco, lê a tabela e não repete a tentativa", async () => {
    const c = clienteFalso({ [FONTE_VIGENTES]: { error: { code: "PGRST205" } }, [FONTE_LEGADA]: { data: [{ id: 2 }] } });
    expect((await consultarVigentes(c, exec)).fonte).toBe(FONTE_LEGADA);
    await consultarVigentes(c, exec);
    expect(c.chamadas).toEqual([FONTE_VIGENTES, FONTE_LEGADA, FONTE_LEGADA]);
  });
  test("erro de permissão ou de rede na visão é propagado, sem ler o histórico bruto", async () => {
    for (const code of ["42501", "PGRST301", undefined]) {
      const c = clienteFalso({ [FONTE_VIGENTES]: { error: { code, message: "falha" } }, [FONTE_LEGADA]: { data: [{ id: 9 }] } });
      await expect(consultarVigentes(c, exec)).rejects.toMatchObject({ message: "falha" });
      expect(c.chamadas).toEqual([FONTE_VIGENTES]);
    }
  });
  test("depois que a visão respondeu, a ausência dela vira erro (nunca volta ao histórico bruto)", async () => {
    const respostas: any = { [FONTE_VIGENTES]: { data: [] }, [FONTE_LEGADA]: { data: [{ id: 9 }] } };
    const c = clienteFalso(respostas);
    await consultarVigentes(c, exec);
    respostas[FONTE_VIGENTES] = { error: { code: "PGRST205" } };
    await expect(consultarVigentes(c, exec)).rejects.toMatchObject({ code: "PGRST205" });
    expect(c.chamadas).not.toContain(FONTE_LEGADA);
  });
  test("erro na tabela de reserva também é propagado", async () => {
    const c = clienteFalso({ [FONTE_VIGENTES]: { error: { code: "42P01" } }, [FONTE_LEGADA]: { error: { code: "42501" } } });
    await expect(consultarVigentes(c, exec)).rejects.toMatchObject({ code: "42501" });
  });
  test("relacaoAusente reconhece só relação inexistente", () => {
    expect(relacaoAusente({ code: "PGRST205" })).toBe(true);
    expect(relacaoAusente({ code: "42P01" })).toBe(true);
    expect(relacaoAusente({ code: "42501" })).toBe(false);
    expect(relacaoAusente(null)).toBe(false);
  });
});

describe("leitores das telas", () => {
  test("página de entregas: resposta vazia vira lista vazia com total zero", async () => {
    const c = clienteFalso({ [FONTE_VIGENTES]: { data: [], count: 0 } });
    expect(await buscarEntregasPagina(c, { page: 0, pageSize: 25, termo: "" })).toEqual({ rows: [], total: 0 });
  });
  test("busca sem colaborador nem EPI correspondente não consulta movimentações", async () => {
    const c = clienteFalso({ colaboradores: { data: [] }, epis: { data: [] } });
    expect(await buscarEntregasPagina(c, { page: 0, pageSize: 25, termo: "zzz" })).toEqual({ rows: [], total: 0 });
    expect(c.chamadas).not.toContain(FONTE_VIGENTES);
  });
  test("falha na busca auxiliar é propagada em vez de parecer lista vazia", async () => {
    const c = clienteFalso({ colaboradores: { error: { code: "42501", message: "negado" } }, epis: { data: [] } });
    await expect(buscarEntregasPagina(c, { page: 0, pageSize: 25, termo: "ana" })).rejects.toMatchObject({ code: "42501" });
  });
  test("anexa o responsável às linhas da listagem e da ficha", async () => {
    const linha = { id: "m1", usuario_responsavel: "u1" };
    const c = clienteFalso({ [FONTE_VIGENTES]: { data: [linha], count: 1 } });
    expect((await buscarEntregasPagina(c, { page: 0, pageSize: 25, termo: "" })).rows[0].responsavel).toEqual({ id: "u1", nome: "Fulana" });
    expect((await buscarMovimentacoesColaborador(c, "c1"))[0].responsavel).toBe("Fulana");
  });
});
