/**
 * Leitura das movimentações vigentes (ledger append-only ACH-02L) para a tela de
 * Entregas e a ficha do colaborador.
 *
 * `movimentacoes_vigentes` devolve as mesmas colunas de `movimentacoes`, sem as linhas
 * canceladas (inclusive a original de uma retificação) e sem as compensações de estoque.
 * Enquanto o ledger não existe no banco, não há cancelamento nem compensação gravados:
 * a tabela inteira é o estado vigente, e é ela que se lê. A troca de fonte só acontece
 * quando o banco responde que a visão não existe; qualquer outro erro é propagado.
 */
export const FONTE_VIGENTES = "movimentacoes_vigentes";
export const FONTE_LEGADA = "movimentacoes";
export type FonteMovimentacoes = typeof FONTE_VIGENTES | typeof FONTE_LEGADA;

type Resposta = { data: any; error: any; count?: number | null };
export type ClienteLeitura = {
  from: (relacao: string) => any;
  rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<Resposta>;
};

/** PostgREST: PGRST205 (relação fora do cache de schema); PostgreSQL: 42P01. */
export function relacaoAusente(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "PGRST205" || code === "42P01";
}

const fontePorCliente = new WeakMap<object, FonteMovimentacoes>();

/**
 * Executa a consulta na visão vigente. Só recorre à tabela quando a visão não existe e
 * nunca depois de a visão já ter respondido para este cliente (o ledger está ativo).
 */
export async function consultarVigentes(
  cliente: ClienteLeitura,
  montar: (consulta: any) => PromiseLike<Resposta>,
): Promise<{ data: any[]; count: number | null; fonte: FonteMovimentacoes }> {
  const conhecida = fontePorCliente.get(cliente);
  if (conhecida !== FONTE_LEGADA) {
    const r = await montar(cliente.from(FONTE_VIGENTES));
    if (!r.error) {
      fontePorCliente.set(cliente, FONTE_VIGENTES);
      return { data: r.data ?? [], count: r.count ?? null, fonte: FONTE_VIGENTES };
    }
    if (conhecida === FONTE_VIGENTES || !relacaoAusente(r.error)) throw r.error;
    fontePorCliente.set(cliente, FONTE_LEGADA);
  }
  const r = await montar(cliente.from(FONTE_LEGADA));
  if (r.error) throw r.error;
  return { data: r.data ?? [], count: r.count ?? null, fonte: FONTE_LEGADA };
}

async function nomesResponsaveis(cliente: ClienteLeitura, linhas: any[]): Promise<Map<string, any>> {
  const ids = Array.from(new Set(linhas.map((m) => m.usuario_responsavel).filter(Boolean))) as string[];
  const mapa = new Map<string, any>();
  if (!ids.length) return mapa;
  const { data, error } = await cliente.rpc("nomes_responsaveis", { p_ids: ids });
  if (error) throw error;
  (data ?? []).forEach((p: any) => mapa.set(p.id, p));
  return mapa;
}

async function idsPorBusca(cliente: ClienteLeitura, tabela: string, colunas: string[], like: string): Promise<string[]> {
  const respostas = await Promise.all(colunas.map((c) => cliente.from(tabela).select("id").ilike(c, like)));
  const ids = new Set<string>();
  for (const r of respostas as Resposta[]) {
    if (r.error) throw r.error;
    (r.data ?? []).forEach((x: any) => ids.add(x.id));
  }
  return Array.from(ids);
}

/** Página do histórico de entregas vigentes, com busca por colaborador ou EPI. */
export async function buscarEntregasPagina(
  cliente: ClienteLeitura,
  { page, pageSize, termo }: { page: number; pageSize: number; termo: string },
): Promise<{ rows: any[]; total: number }> {
  const from = page * pageSize;
  let filtro = "";
  if (termo) {
    // Busca por colaborador (nome/matrícula) ou EPI (nome/código): resolve os ids e filtra a listagem paginada.
    const like = `%${termo.replace(/[%,()]/g, " ")}%`;
    const [cIds, eIds] = await Promise.all([
      idsPorBusca(cliente, "colaboradores", ["nome", "matricula"], like),
      idsPorBusca(cliente, "epis", ["nome", "codigo_produto"], like),
    ]);
    if (!cIds.length && !eIds.length) return { rows: [], total: 0 };
    filtro = [cIds.length ? `colaborador_id.in.(${cIds.join(",")})` : "", eIds.length ? `epi_id.in.(${eIds.join(",")})` : ""]
      .filter(Boolean).join(",");
  }
  const { data, count } = await consultarVigentes(cliente, (consulta) => {
    let q = consulta
      .select("*, epis(nome,codigo_produto), colaboradores(nome,matricula,turno)", { count: "exact" })
      .eq("tipo", "entrega");
    if (filtro) q = q.or(filtro);
    // Itens da mesma operação têm a mesma data: o id desempata e mantém as páginas estáveis.
    return q.order("data_movimentacao", { ascending: false }).order("id", { ascending: false }).range(from, from + pageSize - 1);
  });
  const nomes = await nomesResponsaveis(cliente, data);
  return {
    rows: data.map((e) => ({ ...e, responsavel: e.usuario_responsavel ? nomes.get(e.usuario_responsavel) ?? null : null })),
    total: count ?? data.length,
  };
}

/** Todas as movimentações vigentes de um colaborador, da mais recente para a mais antiga. */
export async function buscarMovimentacoesColaborador(cliente: ClienteLeitura, colaboradorId: string): Promise<any[]> {
  const todas: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data } = await consultarVigentes(cliente, (consulta) => consulta
      .select("id,tipo,quantidade,motivo,observacao,data_movimentacao,usuario_responsavel,epi_id,epis(nome,categoria,tamanho,modelo)")
      .eq("colaborador_id", colaboradorId)
      .order("data_movimentacao", { ascending: false }).order("id", { ascending: false })
      .range(from, from + 999));
    todas.push(...data);
    if (data.length < 1000) break;
  }
  const nomes = await nomesResponsaveis(cliente, todas);
  return todas.map((m) => ({ ...m, responsavel: m.usuario_responsavel ? nomes.get(m.usuario_responsavel)?.nome ?? "—" : "—" }));
}

/** Tipos que retiram o EPI da posse do colaborador (mesma lista de ach02_saldo_posse). */
export const SAIDA_POSSE: ReadonlySet<string> = new Set(["troca", "devolucao_normal", "avariado", "descarte", "perda", "roubo"]);

export type MovimentacaoPosse = { tipo: string; epi_id: string; quantidade: number | string | null; data_movimentacao: string; epis?: any };
export type Posse = { epi_id: string; epis: any; saldo: number; ultima: string };

/**
 * EPIs em posse = saldo por EPI: + entrega, − troca/devolução/avaria/descarte/perda/roubo.
 * Recebe somente movimentações vigentes; ajustes de estoque não alteram a posse.
 */
export function calcularPosse(movs: readonly MovimentacaoPosse[]): Posse[] {
  const porEpi = new Map<string, Posse>();
  for (const m of movs) {
    const sinal = m.tipo === "entrega" ? 1 : SAIDA_POSSE.has(m.tipo) ? -1 : 0;
    if (!sinal) continue;
    const cur = porEpi.get(m.epi_id) ?? { epi_id: m.epi_id, epis: m.epis, saldo: 0, ultima: "" };
    cur.saldo += sinal * Number(m.quantidade ?? 0);
    if (m.tipo === "entrega" && m.data_movimentacao > cur.ultima) cur.ultima = m.data_movimentacao;
    porEpi.set(m.epi_id, cur);
  }
  return Array.from(porEpi.values()).filter((p) => p.saldo > 0).sort((a, b) => b.ultima.localeCompare(a.ultima));
}
