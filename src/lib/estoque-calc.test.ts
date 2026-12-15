// @ts-nocheck -- executado com "bun test" (tipos de bun:test não instalados)
import { describe, expect, test } from "bun:test";
import { CONSUMO_ZERO, DIA_MS, agregarConsumo, calcLeadTime, calcularLinha, consumoDiario } from "./estoque-calc";

const REF = Date.parse("2026-06-30T12:00:00Z");
const ha = (dias: number) => new Date(REF - dias * DIA_MS).toISOString();
const epi = (estoque_atual: number, estoque_minimo = 5, dias_seguranca = 20) => ({ id: "e", estoque_atual, estoque_minimo, dias_seguranca });

describe("motor de estoque sobre entregas vigentes", () => {
  test("janelas de 30, 90 e 365 dias somam por EPI", () => {
    const c = agregarConsumo([
      { epi_id: "a", quantidade: 6, data_movimentacao: ha(10) },
      { epi_id: "a", quantidade: 12, data_movimentacao: ha(60) },
      { epi_id: "a", quantidade: 20, data_movimentacao: ha(200) },
      { epi_id: "b", quantidade: 1, data_movimentacao: ha(5) },
    ], REF);
    expect(c.get("a")).toEqual({ d30: 6, d90: 18, d365: 38 });
    expect(c.get("b")).toEqual({ d30: 1, d90: 1, d365: 1 });
  });

  test("consumo diário prioriza 90 dias, depois 30, depois 365", () => {
    expect(consumoDiario({ d30: 6, d90: 18, d365: 38 })).toBe(18 / 90);
    expect(consumoDiario({ d30: 0, d90: 0, d365: 30 })).toBe(30 / 365);
    expect(consumoDiario(CONSUMO_ZERO)).toBe(0);
  });

  test("compra sugerida = consumo × (período sem reposição + segurança) − (estoque + em trânsito)", () => {
    const l = calcularLinha(epi(5, 50), { d30: 45, d90: 45, d365: 45 }, 0, 40);
    expect(l.sugerido).toBe(25); // 0,5 × (40 + 20) − 5
    expect(calcularLinha(epi(5, 50), { d30: 45, d90: 45, d365: 45 }, 20, 40).sugerido).toBe(5);
    expect(l.prioridade).toBe("alta");
    expect(l.nivel).toBe("critico");
    expect(l.minimoEfetivo).toBe(24); // ceil(0,5 × (40 + 7))
  });

  test("estoque suficiente não gera compra", () => {
    const l = calcularLinha(epi(500), { d30: 9, d90: 9, d365: 9 }, 0, 40);
    expect([l.sugerido, l.prioridade, l.nivel]).toEqual([0, "baixa", "normal"]);
  });

  test("uma entrega cancelada, se fosse contada, mudaria a sugestão", () => {
    const vigente = calcularLinha(epi(10), { d30: 3, d90: 3, d365: 3 }, 0, 40);
    const bruto = calcularLinha(epi(10), { d30: 93, d90: 93, d365: 93 }, 0, 40);
    expect(vigente.sugerido).toBe(0);
    expect(bruto.sugerido).toBeGreaterThan(0);
  });

  test("sem consumo: usa o mínimo cadastrado e não sugere compra", () => {
    const l = calcularLinha(epi(4, 10), CONSUMO_ZERO, 0, 40);
    expect([l.sugerido, l.minimoCalc, l.minimoEfetivo, l.nivel, l.ruptura, l.cobertura]).toEqual([0, null, 10, "critico", null, Infinity]);
  });

  test("lead time: dia do pedido já passado usa o próximo ciclo; recebimento sempre depois do pedido", () => {
    const l = calcLeadTime(20, 10, new Date(2026, 5, 25));
    expect([l.pedido.getMonth(), l.pedido.getDate(), l.recebimento.getMonth(), l.recebimento.getDate()]).toEqual([6, 20, 7, 10]);
    expect(l.dias).toBe(l.diasAtePedido + l.diasEntrega);
    expect([l.diasAtePedido, l.diasEntrega]).toEqual([25, 21]);
    expect(calcLeadTime(20, 10, new Date(2026, 5, 20)).diasAtePedido).toBe(0);
  });
});
