import { defineTool } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { supabaseForUser } from "../supabase";
import { listarMovimentacoesRecentes, type ClienteLeitura } from "../../movimentacoes-vigentes";

export default defineTool({
  name: "list_movimentacoes",
  title: "Últimas movimentações",
  description: "Lista movimentações de estoque (entregas, devoluções, ajustes, entradas) vigentes mais recentes (entregas canceladas, substituídas por correção e estornos de estoque não aparecem), com filtros opcionais por tipo e período.",
  inputSchema: {
    tipo: z.enum([
      "entrega", "devolucao_normal", "avariado", "descarte", "troca",
      "perda", "roubo", "entrada_estoque", "ajuste_entrada", "ajuste_saida",
    ]).optional().describe("Filtro por tipo de movimentação."),
    since: z.string().optional().describe("Data ISO mínima (data_movimentacao >= since)."),
    limit: z.number().int().min(1).max(200).optional(),
  },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ tipo, since, limit }, ctx) => {
    if (!ctx.isAuthenticated()) return { content: [{ type: "text", text: "Não autenticado" }], isError: true };
    const sb = supabaseForUser(ctx);
    // Mesmo cliente do usuário (token dele, RLS aplicada); só muda a relação lida.
    let data: any[];
    try {
      data = await listarMovimentacoesRecentes(sb as unknown as ClienteLeitura, { tipo, since, limit });
    } catch (error) {
      const text = (error as { message?: string } | null)?.message ?? "Falha ao consultar movimentações";
      return { content: [{ type: "text", text }], isError: true };
    }
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      structuredContent: { items: data },
    };
  },
});
