/**
 * Evolução do estoque no Dashboard (últimos 6 meses até o período selecionado).
 *
 * Entradas e saídas de cada mês vêm das movimentações VIGENTES: uma entrega cancelada ou a
 * original de uma retificação não é saída, e a compensação que devolveu o estoque não é entrada.
 * O saldo de cada mês vem do histórico FÍSICO completo: a entrega cancelada baixou o estoque
 * na data dela e a compensação só o devolveu na data do cancelamento.
 */
export const ENTRADA_TIPOS: ReadonlySet<string> = new Set(["entrada_estoque", "ajuste_entrada", "devolucao_normal"]);
export const SAIDA_TIPOS: ReadonlySet<string> = new Set(["entrega", "ajuste_saida"]);

const MESES_CURTO = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"];

type Mov = { tipo: string; quantidade: number | string | null; data_movimentacao: string };
export type BucketEvolucao = { key: string; label: string; entradas: number; saidas: number; liquido: number };
export type EvolucaoBruta = { buckets: BucketEvolucao[]; liquidoPosterior: number };

const sinal = (tipo: string) => (ENTRADA_TIPOS.has(tipo) ? 1 : SAIDA_TIPOS.has(tipo) ? -1 : 0);

/**
 * `vigentes` alimenta as barras de entradas e saídas; `fisicas` alimenta o saldo
 * (`liquido` de cada mês e `liquidoPosterior`, o que ocorreu depois do fim do período).
 */
export function montarEvolucao(vigentes: readonly Mov[], fisicas: readonly Mov[], ano: number, mes: number): EvolucaoBruta {
  const buckets: BucketEvolucao[] = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(ano, mes - i, 1);
    buckets.push({ key: `${d.getFullYear()}-${d.getMonth()}`, label: `${MESES_CURTO[d.getMonth()]}/${String(d.getFullYear()).slice(2)}`, entradas: 0, saidas: 0, liquido: 0 });
  }
  const idx = new Map(buckets.map((b, i) => [b.key, i]));
  const fimMs = new Date(ano, mes + 1, 1, 0, 0, 0).getTime();
  const bucketDe = (m: Mov) => {
    const d = new Date(m.data_movimentacao);
    if (d.getTime() >= fimMs) return "posterior" as const;
    const i = idx.get(`${d.getFullYear()}-${d.getMonth()}`);
    return i === undefined ? null : buckets[i]!;
  };
  for (const m of vigentes) {
    const b = bucketDe(m);
    if (!b || b === "posterior") continue;
    const q = Number(m.quantidade ?? 0);
    if (ENTRADA_TIPOS.has(m.tipo)) b.entradas += q;
    else if (SAIDA_TIPOS.has(m.tipo)) b.saidas += q;
  }
  let liquidoPosterior = 0;
  for (const m of fisicas) {
    const b = bucketDe(m);
    if (!b) continue;
    const delta = sinal(m.tipo) * Number(m.quantidade ?? 0);
    if (b === "posterior") liquidoPosterior += delta;
    else b.liquido += delta;
  }
  return { buckets, liquidoPosterior };
}

/** Saldo ao fim de cada mês, voltando do estoque atual pelo movimento físico. */
export function reconstruirSaldo(evolucao: EvolucaoBruta | undefined, estoqueTotal: number): (BucketEvolucao & { saldo: number })[] {
  const buckets = evolucao?.buckets ?? [];
  let saldo = estoqueTotal - (evolucao?.liquidoPosterior ?? 0);
  const out: (BucketEvolucao & { saldo: number })[] = [];
  for (let i = buckets.length - 1; i >= 0; i--) {
    const b = buckets[i]!;
    out[i] = { ...b, saldo: Math.max(0, saldo) };
    saldo -= b.liquido;
  }
  return out;
}
