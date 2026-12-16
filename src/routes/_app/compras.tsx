import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { FileSpreadsheet, FileText, PackagePlus, Save, Search, Check, Trash2, AlertTriangle, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { useAuth, canManageRegistros } from "@/lib/auth";
import { CATEGORIAS_EPI } from "@/lib/constants";
import * as XLSX from "xlsx";
import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";
import { DIA_MS, agregarConsumo, calcLeadTime, calcularLinha, CONSUMO_ZERO, DIAS_SEGURANCA_MINIMO, SEM_CONSUMO_LABEL } from "@/lib/estoque-calc";
import { StatCard, StockLevel, ConsumptionCell, CoverageIndicator, PriorityBadge, MetricValue, fmtNum } from "@/components/metrics";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Info } from "lucide-react";
import { fetchEntregasDesde } from "@/lib/consumo";
import { PlanejamentoTamanho } from "@/components/PlanejamentoTamanho";
import { FalhaConsumo } from "@/components/FalhaConsumo";

const SEM_ENTREGAS: Awaited<ReturnType<typeof fetchEntregasDesde>> = [];



export const Route = createFileRoute("/_app/compras")({
  component: ComprasPage,
  head: () => ({
    meta: [
      { title: "Planejamento de Compras · EPI Control" },
      { name: "description", content: "Planejamento de reposição de EPIs com consumo médio, período sem reposição, pedidos em trânsito e previsão de ruptura." },
      { property: "og:title", content: "Planejamento de Compras · EPI Control" },
      { property: "og:description", content: "Planejamento de reposição de EPIs com consumo médio, período sem reposição, pedidos em trânsito e previsão de ruptura." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
});

// Motor de cálculo compartilhado (mesmas fórmulas, agora reutilizadas por EPIs/Dashboard).
export { calcLeadTime };


type Epi = {
  id: string; nome: string; categoria: string; codigo_produto: string | null; tamanho: string | null;
  estoque_atual: number; estoque_minimo: number; dias_seguranca: number; status: string;
};

type Pedido = {
  id: string; epi_id: string; quantidade: number; data_pedido: string;
  data_prevista: string | null; status: string;
};

const fmtDate = (d: Date) => d.toLocaleDateString("pt-BR");

function ComprasPage() {
  const { role, user } = useAuth();
  const podeConfigurar = canManageRegistros(role);
  const qc = useQueryClient();
  const [visao, setVisao] = useState<"estoque" | "tamanho">("estoque");
  const [search, setSearch] = useState("");
  const [filterCat, setFilterCat] = useState("all");
  const [ajustes, setAjustes] = useState<Record<string, number>>({});

  // período do planejamento (mês/ano corrente)
  const hojeRef = useMemo(() => new Date(), []);
  const ano = hojeRef.getFullYear();
  const mes = hojeRef.getMonth() + 1;

  const { data: salvos = [], isLoading: salvosLoading } = useQuery({
    queryKey: ["compras-ajustes", ano, mes],
    queryFn: async () =>
      ((await supabase.from("compras_ajustes")
        .select("epi_id,quantidade,sugestao_registrada,justificativa")
        .eq("ano", ano).eq("mes", mes)).data ?? []) as unknown as
        { epi_id: string; quantidade: number; sugestao_registrada: number; justificativa: string | null }[],
  });
  const salvosMap = useMemo(() => new Map(salvos.map((s) => [s.epi_id, s])), [salvos]);

  const { data: config } = useQuery({
    queryKey: ["compras-config"],
    queryFn: async () => (await supabase.from("compras_config").select("*").limit(1).maybeSingle()).data,
  });

  const [diaPedido, setDiaPedido] = useState<number | null>(null);
  const [diaReceb, setDiaReceb] = useState<number | null>(null);
  const dp = diaPedido ?? config?.dia_pedido ?? 20;
  const dr = diaReceb ?? config?.dia_recebimento ?? 10;
  const lead = useMemo(() => calcLeadTime(dp, dr), [dp, dr]);

  const { data: epis = [] } = useQuery({
    queryKey: ["compras-epis"],
    queryFn: async () => ((await supabase.from("epis").select("*").eq("status", "ativo").order("nome")).data ?? []) as unknown as Epi[],
  });

  const desde = useMemo(() => new Date(Date.now() - 365 * DIA_MS).toISOString(), []);
  const { data: movsLidas, isError: erroConsumo, isFetching: consultandoConsumo, refetch: recarregarConsumo } = useQuery({
    queryKey: ["compras-movs"],
    queryFn: () => fetchEntregasDesde(desde),
  });
  const movs = movsLidas ?? SEM_ENTREGAS;
  // Falha sem nenhuma leitura anterior: não há consumo conhecido, e isso não é consumo zero.
  const consumoIndisponivel = erroConsumo && movsLidas === undefined;

  const { data: pedidos = [] } = useQuery({
    queryKey: ["compras-pedidos"],
    queryFn: async () => ((await supabase.from("pedidos_compra")
      .select("id,epi_id,quantidade,data_pedido,data_prevista,status")
      .order("data_pedido", { ascending: false })).data ?? []) as unknown as Pedido[],
  });

  const emTransito = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of pedidos) {
      if (p.status !== "em_aberto") continue;
      map.set(p.epi_id, (map.get(p.epi_id) ?? 0) + Number(p.quantidade ?? 0));
    }
    return map;
  }, [pedidos]);

  const { data: perfil } = useQuery({
    queryKey: ["compras-perfil", user?.id],
    enabled: !!user?.id,
    queryFn: async () => (await supabase.from("profiles").select("nome").eq("id", user!.id).maybeSingle()).data,
  });
  const emissor = perfil?.nome ?? user?.email ?? "—";

  const consumo = useMemo(() => agregarConsumo(movs as any[]), [movs]);

  const linhas = useMemo(() => {
    const arr = epis.map((e) => {
      const m = calcularLinha(e, consumo.get(e.id) ?? CONSUMO_ZERO, emTransito.get(e.id) ?? 0, lead.dias);
      return { epi: e, ...m };

    });
    const ordem = { alta: 0, media: 1, baixa: 2 } as const;
    return arr.sort((a, b) => ordem[a.prioridade] - ordem[b.prioridade] || a.cobertura - b.cobertura);
  }, [epis, consumo, emTransito, lead.dias]);

  // ajustes salvos: a quantidade informada manualmente persiste por período (mês/ano)
  const [ajustesCarregados, setAjustesCarregados] = useState(false);
  const [justs, setJusts] = useState<Record<string, string>>({});
  useEffect(() => {
    // Sem o consumo lido, a sugestão ainda não existe: não preencher as quantidades com zero.
    if (ajustesCarregados || !linhas.length || salvosLoading || movsLidas === undefined) return;
    const map: Record<string, number> = {};
    const js: Record<string, string> = {};
    for (const l of linhas) {
      const s = salvosMap.get(l.epi.id);
      map[l.epi.id] = s ? Number(s.quantidade) : l.sugerido;
      if (s?.justificativa) js[l.epi.id] = s.justificativa;
    }
    setAjustes(map);
    setJusts(js);
    setAjustesCarregados(true);
  }, [linhas, salvosMap, salvosLoading, ajustesCarregados]);

  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const persistir = useCallback((epiId: string, quantidade: number, sugestao: number, justificativa?: string) => {
    clearTimeout(timers.current[epiId]);
    timers.current[epiId] = setTimeout(async () => {
      const payload: Record<string, unknown> = { epi_id: epiId, ano, mes, quantidade, sugestao_registrada: sugestao, usuario_responsavel: user?.id ?? null };
      if (justificativa !== undefined) payload.justificativa = justificativa.trim() || null;
      const { error } = await supabase.from("compras_ajustes").upsert(payload as any, { onConflict: "epi_id,ano,mes" });
      if (error) toast.error(`Falha ao salvar quantidade: ${error.message}`);
      else qc.invalidateQueries({ queryKey: ["compras-ajustes", ano, mes] });
    }, 700);
  }, [ano, mes, qc, user?.id]);

  useEffect(() => () => { Object.values(timers.current).forEach(clearTimeout); }, []);

  const qtdDe = (l: (typeof linhas)[number]) => ajustes[l.epi.id] ?? l.sugerido;

  // divergência entre a sugestão vigente e a sugestão registrada no momento do ajuste
  const divergenciaDe = (l: (typeof linhas)[number]) => {
    const s = salvosMap.get(l.epi.id);
    if (!s) return null;
    const registrada = Number(s.sugestao_registrada);
    return registrada === l.sugerido ? null : { registrada, atual: l.sugerido };
  };

  function restaurarSugestao(l: (typeof linhas)[number]) {
    setAjustes((p) => ({ ...p, [l.epi.id]: l.sugerido }));
    persistir(l.epi.id, l.sugerido, l.sugerido);
  }


  const filtradas = linhas.filter((l) => {
    if (filterCat !== "all" && l.epi.categoria !== filterCat) return false;
    if (search && !`${l.epi.nome} ${l.epi.codigo_produto ?? ""}`.toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  });

  const resumo = useMemo(() => {
    let ruptura = 0, atencao = 0, comCompra = 0, totalQtd = 0;
    for (const l of filtradas) {
      if (l.prioridade === "alta") ruptura++;
      else if (l.prioridade === "media") atencao++;
      // Indicadores usam a compra sugerida (mesma lógica da Central), não a quantidade adotada.
      if (l.sugerido > 0) { comCompra++; totalQtd += l.sugerido; }
    }
    return { ruptura, atencao, comCompra, totalQtd };
  }, [filtradas]);

  const renderSugerido = (l: (typeof linhas)[number], necessidade: number) => (
    <>
                    <Popover>
                      <PopoverTrigger asChild>
                        <button type="button" className="inline-flex items-center gap-1 text-xl font-bold tabular-nums underline decoration-dotted underline-offset-4 hover:text-primary" title="Ver cálculo">
                          {l.sugerido}<Info className="h-3.5 w-3.5 text-muted-foreground" />
                        </button>
                      </PopoverTrigger>
                      <PopoverContent align="end" className="w-80 text-sm">
                        <div className="font-semibold mb-2">Compra sugerida: {l.sugerido} {l.sugerido === 1 ? "unidade" : "unidades"}</div>
                        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 tabular-nums">
                          <dt className="text-muted-foreground">Consumo diário</dt><dd>{fmtNum(l.diario, 2)}</dd>
                          <dt className="text-muted-foreground">Base do consumo</dt><dd className="text-xs">{l.c.d90 > 0 ? `90d: ${l.c.d90}` : l.c.d30 > 0 ? `30d: ${l.c.d30}` : `365d: ${l.c.d365}`}</dd>
                          <dt className="text-muted-foreground">Período sem reposição</dt><dd>{lead.dias} dias</dd>
                          <dt className="text-muted-foreground text-xs pl-2">espera até pedido {lead.diasAtePedido}d + prazo fornecedor {lead.diasEntrega}d</dt><dd />
                          <dt className="text-muted-foreground">Segurança</dt><dd>{l.diasSeg} dias</dd>
                          <dt className="text-muted-foreground">Período considerado</dt><dd>{lead.dias + l.diasSeg} dias</dd>
                          <dt className="text-muted-foreground">Necessidade calculada</dt><dd>{necessidade}</dd>
                          <dt className="text-muted-foreground text-xs pl-2">= {fmtNum(l.diario, 2)} × ({lead.dias} + {l.diasSeg})</dt><dd />
                          <dt className="text-muted-foreground">Estoque atual</dt><dd>{l.epi.estoque_atual}</dd>
                          <dt className="text-muted-foreground">Em trânsito</dt><dd>{l.transito}</dd>
                          <dt className="text-muted-foreground">Estoque disponível</dt><dd>{l.disponivel}</dd>
                          <dt className="font-semibold border-t pt-1">Quantidade sugerida</dt><dd className="font-semibold border-t pt-1">{l.sugerido}</dd>
                        </dl>
                        <div className="mt-2 text-xs rounded bg-primary/10 p-2 space-y-0.5">
                          <div>Quantidade adotada: <b>{qtdDe(l)} {qtdDe(l) === 1 ? "unidade" : "unidades"}</b></div>
                          <div className="text-muted-foreground">{qtdDe(l) !== l.sugerido ? `Ajuste manual · sugestão automática: ${l.sugerido} unidades` : "Sem ajuste manual (= sugestão automática)"}</div>
                        </div>
                        {!(l.diario > 0) && <p className="mt-2 text-xs text-muted-foreground">{SEM_CONSUMO_LABEL} nos últimos 365 dias.</p>}
                      </PopoverContent>
                    </Popover>
    </>
  );
  const renderAdotada = (l: (typeof linhas)[number]) => (
    <>
                    <div className="flex items-center justify-end gap-1">
                      {(() => {
                        const div = divergenciaDe(l);
                        if (!div) return null;
                        return (
                          <TooltipProvider>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="text-warning"><AlertTriangle className="h-4 w-4" /></span>
                              </TooltipTrigger>
                              <TooltipContent>
                                <p className="text-xs">
                                  A sugestão mudou de {div.registrada} para {div.atual} desde o seu ajuste.
                                  <br />Sua quantidade foi mantida.
                                </p>
                              </TooltipContent>
                            </Tooltip>
                          </TooltipProvider>
                        );
                      })()}
                      {divergenciaDe(l) && (
                        <Button size="icon" variant="ghost" className="h-7 w-7" title="Usar sugestão atual" onClick={() => restaurarSugestao(l)}>
                          <RotateCcw className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      <Input
                        type="number" min={0} className="h-9 w-24 text-right"
                        value={qtdDe(l)}
                        onChange={(e) => {
                          const v = Math.max(0, Number(e.target.value) || 0);
                          setAjustes((p) => ({ ...p, [l.epi.id]: v }));
                          persistir(l.epi.id, v, l.sugerido);
                        }}
                      />
                    </div>
                    {qtdDe(l) !== l.sugerido && <div className="text-[11px] text-primary mt-0.5">ajustada (sugestão {l.sugerido})</div>}
                    {(() => {
                      const d = qtdDe(l) - l.sugerido;
                      return (
                        <div className={`text-[11px] num mt-0.5 ${d === 0 ? "text-muted-foreground" : "font-semibold"}`} title="Quantidade adotada − quantidade sugerida">
                          Diferença: {d > 0 ? `+${d}` : d < 0 ? `−${-d}` : "0"}
                        </div>
                      );
                    })()}
                    {qtdDe(l) !== l.sugerido && (
                      <Input
                        className="h-7 mt-1 w-full min-w-[9rem] text-xs" placeholder="Justificativa (opcional)"
                        value={justs[l.epi.id] ?? ""}
                        onChange={(e) => {
                          const t = e.target.value;
                          setJusts((p) => ({ ...p, [l.epi.id]: t }));
                          persistir(l.epi.id, qtdDe(l), l.sugerido, t);
                        }}
                      />
                    )}
                    <div className="text-[10px] text-muted-foreground mt-0.5">será solicitada no pedido</div>
    </>
  );



  async function salvarConfig() {
    if (dp < 1 || dp > 31 || dr < 1 || dr > 31) { toast.error("Informe dias entre 1 e 31"); return; }
    const payload = { dia_pedido: dp, dia_recebimento: dr };
    const { error } = config?.id
      ? await supabase.from("compras_config").update(payload).eq("id", config.id)
      : await supabase.from("compras_config").insert(payload);
    if (error) toast.error(error.message);
    else { toast.success("Configuração salva"); qc.invalidateQueries({ queryKey: ["compras-config"] }); }
  }

  async function registrarPedidos() {
    const itens = filtradas.filter((l) => qtdDe(l) > 0);
    if (!itens.length) { toast.info("Nenhum item com quantidade a solicitar"); return; }
    const { error } = await supabase.from("pedidos_compra").insert(
      itens.map((l) => ({
        epi_id: l.epi.id,
        quantidade: qtdDe(l),
        observacao: qtdDe(l) !== l.sugerido
          ? `Sugerida: ${l.sugerido} · adotada: ${qtdDe(l)}${justs[l.epi.id]?.trim() ? ` · justificativa: ${justs[l.epi.id].trim()}` : ""}`
          : `Sugerida: ${l.sugerido} · adotada: ${qtdDe(l)}`,
        data_prevista: lead.recebimento.toISOString().slice(0, 10),
        usuario_responsavel: user?.id ?? null,
      })) as any,
    );
    if (error) { toast.error(error.message); return; }
    toast.success(`${itens.length} pedido(s) registrado(s) em aberto`);
    qc.invalidateQueries({ queryKey: ["compras-pedidos"] });
  }

  async function receberPedido(id: string) {
    const { error } = await supabase.from("pedidos_compra")
      .update({ status: "recebido", data_recebimento: new Date().toISOString() } as any).eq("id", id);
    if (error) toast.error(error.message);
    else { toast.success("Pedido marcado como recebido"); qc.invalidateQueries({ queryKey: ["compras-pedidos"] }); }
  }

  async function excluirPedido(id: string) {
    const { error } = await supabase.from("pedidos_compra").delete().eq("id", id);
    if (error) toast.error(error.message);
    else { toast.success("Pedido excluído"); qc.invalidateQueries({ queryKey: ["compras-pedidos"] }); }
  }

  const prioridadeLabel = (p: string) => (p === "alta" ? "🔴 Alta" : p === "media" ? "🟡 Média" : "🟢 Baixa");
  const coberturaLabel = (p: string) => (p === "alta" ? "🔴 Ruptura próxima" : p === "media" ? "🟡 Atenção" : "🟢 Cobertura excelente");

  function pedidoRows() {
    const agora = new Date().toLocaleString("pt-BR");
    return filtradas.filter((l) => qtdDe(l) > 0).map((l) => ({
      "Código do produto": l.epi.codigo_produto ?? "Código não cadastrado",
      Nome: l.epi.nome,
      Categoria: l.epi.categoria,
      "Estoque atual": l.epi.estoque_atual,
      "Pedido em trânsito": l.transito,
      "Consumo médio diário": Number(l.diario.toFixed(2)),
      "Consumo médio mensal": Number(l.mensal.toFixed(1)),
      "Cobertura (dias)": Number.isFinite(l.cobertura) ? Math.floor(l.cobertura) : "—",
      "Período sem reposição (dias)": lead.dias,
      "Estoque de segurança (dias)": l.epi.dias_seguranca,
      "Previsão de ruptura": l.ruptura ? fmtDate(l.ruptura) : "Sem consumo suficiente para previsão",
      "Quantidade sugerida": l.sugerido,
      "Quantidade adotada (solicitada)": qtdDe(l),
      "Diferença (adotada − sugerida)": qtdDe(l) - l.sugerido,
      "Justificativa": justs[l.epi.id]?.trim() ?? "",
      "Divergência da sugestão": (() => { const d = divergenciaDe(l); return d ? `Sugestão mudou de ${d.registrada} para ${d.atual}` : ""; })(),
      Prioridade: prioridadeLabel(l.prioridade).replace(/[^\wÀ-ÿ]/g, "").trim(),
      "Responsável pela emissão": emissor,
      "Data e hora da geração": agora,
    }));
  }

  function gerarExcel() {
    const rows = pedidoRows();
    if (!rows.length) { toast.info("Nenhum item com quantidade a solicitar"); return; }
    const ws = XLSX.utils.json_to_sheet(rows);
    ws["!cols"] = Object.keys(rows[0]).map((k) => ({ wch: Math.max(14, k.length + 2) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Pedido");
    XLSX.writeFile(wb, `pedido_compras_${Date.now()}.xlsx`);
    toast.success("Pedido gerado em Excel");
  }

  function gerarPdf() {
    const rows = pedidoRows();
    if (!rows.length) { toast.info("Nenhum item com quantidade a solicitar"); return; }
    const doc = new jsPDF({ orientation: "landscape", unit: "pt" });
    const w = doc.internal.pageSize.getWidth();
    doc.setFontSize(14); doc.setFont("helvetica", "bold");
    doc.text("EpiControl GPS", 40, 40);
    doc.setFontSize(11); doc.setFont("helvetica", "normal");
    doc.text("Pedido de Compra do Mês", 40, 58);
    doc.setFontSize(9); doc.setTextColor(120);
    doc.text(`Emitido em: ${new Date().toLocaleString("pt-BR")}`, w - 40, 40, { align: "right" });
    doc.text(`Responsável: ${emissor}`, w - 40, 54, { align: "right" });
    doc.text(`Período sem reposição: ${lead.dias} dias`, w - 40, 68, { align: "right" });
    doc.setTextColor(0);
    autoTable(doc, {
      startY: 90,
      head: [["Código", "Nome", "Categoria", "Estoque", "Trânsito", "Cons./dia", "Cons./mês", "Cobertura", "S/ repos.(d)", "Seg.(d)", "Ruptura", "Sugerido", "Adotado (pedido)", "Dif.", "Prioridade"]],
      body: rows.map((r) => [
        r["Código do produto"], r.Nome, r.Categoria, String(r["Estoque atual"]), String(r["Pedido em trânsito"]),
        String(r["Consumo médio diário"]), String(r["Consumo médio mensal"]), String(r["Cobertura (dias)"]),
        String(r["Período sem reposição (dias)"]), String(r["Estoque de segurança (dias)"]), String(r["Previsão de ruptura"]),
        String(r["Quantidade sugerida"]), String(r["Quantidade adotada (solicitada)"]), String(r["Diferença (adotada − sugerida)"]), String(r.Prioridade),
      ]),
      styles: { fontSize: 7, cellPadding: 3 },
      headStyles: { fillColor: [30, 64, 175], textColor: 255, fontStyle: "bold" },
      alternateRowStyles: { fillColor: [245, 247, 250] },
      margin: { left: 40, right: 40 },
    });
    doc.save(`pedido_compras_${Date.now()}.pdf`);
    toast.success("Pedido gerado em PDF");
  }

  const nomeEpi = (id: string) => epis.find((e) => e.id === id)?.nome ?? "—";

  return (
    <div className="p-4 md:p-8 space-y-6">
      <div>
        <h1 className="text-3xl md:text-4xl font-bold tracking-tight">Planejamento de Compras</h1>
        <p className="text-sm text-muted-foreground mt-1">Reposição baseada em consumo, período sem reposição, pedidos em trânsito e previsão de ruptura</p>
      </div>
      <div className="inline-flex rounded-lg border bg-muted/40 p-1 text-sm">
        {([["estoque", "Planejamento de estoque"], ["tamanho", "Planejamento por tamanho"]] as const).map(([v, l]) => (
          <button key={v} type="button" onClick={() => setVisao(v)}
            className={`rounded-md px-3 py-1.5 font-medium transition-colors ${visao === v ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground"}`}>{l}</button>
        ))}
      </div>

      {visao === "tamanho" ? <PlanejamentoTamanho /> : consumoIndisponivel ? (
        <FalhaConsumo onRetry={() => recarregarConsumo()} tentando={consultandoConsumo}>
          O planejamento de compras depende do consumo e não é exibido até a leitura funcionar.
        </FalhaConsumo>
      ) : <>
      {erroConsumo && (
        <FalhaConsumo onRetry={() => recarregarConsumo()} tentando={consultandoConsumo}>
          A atualização falhou; os valores abaixo são da última leitura bem-sucedida.
        </FalhaConsumo>
      )}

      <div className="grid gap-3 grid-cols-2 xl:grid-cols-4">
        <StatCard icon={AlertTriangle} label="EPIs em ruptura" value={resumo.ruptura} tone={resumo.ruptura ? "danger" : "neutral"} hint="acabam antes da reposição" />
        <StatCard icon={AlertTriangle} label="EPIs em atenção" value={resumo.atencao} tone={resumo.atencao ? "warning" : "neutral"} hint="dentro do estoque de segurança" />
        <StatCard icon={PackagePlus} label="Compra necessária" value={resumo.comCompra} hint="itens com sugestão maior que zero" />
        <StatCard icon={PackagePlus} label="Quantidade total" value={fmtNum(resumo.totalQtd)} tone={resumo.totalQtd ? "success" : "neutral"} hint="unidades a solicitar" />
      </div>

      <details className="group rounded-lg border bg-card text-sm">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 [&::-webkit-details-marker]:hidden">
          <span className="type-label">Período sem reposição</span>
          <span><b className="num">{lead.dias} dias</b> <span className="text-muted-foreground text-xs">· próximo pedido {fmtDate(lead.pedido)} · recebimento {fmtDate(lead.recebimento)}</span></span>
          <span className="ml-auto text-xs font-medium text-primary group-open:hidden">{podeConfigurar ? "Ver detalhes e ajustar" : "Ver detalhes"}</span>
          <span className="ml-auto hidden text-xs font-medium text-primary group-open:inline">Recolher</span>
        </summary>
        <div className="space-y-3 border-t px-4 py-3">
          <p className="text-muted-foreground text-xs">
            Hoje → próximo pedido {fmtDate(lead.pedido)}: {lead.diasAtePedido}d de espera + {lead.diasEntrega}d de prazo do fornecedor → recebimento {fmtDate(lead.recebimento)}. O estoque atual + em trânsito precisa durar até esse recebimento.
          </p>
          <div className="grid md:grid-cols-3 gap-3 items-end">
            <div className="space-y-1.5"><Label className="text-xs">Dia do envio do pedido</Label>
              <Input type="number" min={1} max={31} value={dp} disabled={!podeConfigurar} onChange={(e) => setDiaPedido(Number(e.target.value))} />
            </div>
            <div className="space-y-1.5"><Label className="text-xs">Dia previsto de recebimento</Label>
              <Input type="number" min={1} max={31} value={dr} disabled={!podeConfigurar} onChange={(e) => setDiaReceb(Number(e.target.value))} />
            </div>
            {podeConfigurar && (
              <Button variant="outline" onClick={salvarConfig}><Save className="h-4 w-4 mr-2" /> Salvar configuração</Button>
            )}
          </div>
        </div>
      </details>


      <Card className="p-3 flex flex-col md:flex-row gap-2">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input placeholder="Buscar por nome ou código…" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-9" />
        </div>
        <Select value={filterCat} onValueChange={setFilterCat}>
          <SelectTrigger className="md:w-56"><SelectValue placeholder="Categoria" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Todas categorias</SelectItem>
            {CATEGORIAS_EPI.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
          </SelectContent>
        </Select>
        <Button variant="outline" onClick={gerarExcel}><FileSpreadsheet className="h-4 w-4 mr-2" /> Gerar Pedido do Mês (Excel)</Button>
        <Button variant="outline" onClick={gerarPdf}><FileText className="h-4 w-4 mr-2" /> PDF</Button>
        {podeConfigurar && (
          <Button onClick={registrarPedidos}><PackagePlus className="h-4 w-4 mr-2" /> Registrar pedidos em aberto</Button>
        )}
      </Card>

      <div className="md:hidden space-y-3">
        {filtradas.map((l) => {
          const necessidade = Math.ceil(l.diario * lead.dias + l.estoqueSeg);
          return (
            <Card key={l.epi.id} className="p-4 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-semibold leading-tight">{l.epi.nome}{l.epi.tamanho ? <span className="ml-1.5 text-xs font-semibold rounded bg-muted px-1.5 py-0.5">{l.epi.tamanho}</span> : null}</div>
                  <div className="text-xs text-muted-foreground">
                    {l.epi.codigo_produto ? <span className="font-mono">{l.epi.codigo_produto}</span> : <span className="italic">código não cadastrado</span>}
                    {" · "}{l.epi.categoria}
                  </div>
                </div>
                <PriorityBadge prioridade={l.prioridade} />
              </div>
              <div className="grid grid-cols-3 gap-2 border-t pt-3 text-left">
                <div><div className="type-label">Estoque</div><StockLevel atual={l.epi.estoque_atual} minimoCalc={l.minimoCalc} minimoCadastrado={l.epi.estoque_minimo} nivel={l.nivel} /></div>
                <div><div className="type-label">Cobertura</div><CoverageIndicator cobertura={l.cobertura} ruptura={l.ruptura} leadDias={lead.dias} /></div>
                <div><div className="type-label">Necessidade</div><MetricValue value={fmtNum(necessidade)} size="sm" sub={`${l.transito > 0 ? `+${l.transito} em trânsito` : "0 em trânsito"}`} /></div>
              </div>
              <div className="flex items-end justify-between gap-3 border-t pt-3">
                <div><div className="type-label">Compra sugerida</div>{renderSugerido(l, necessidade)}</div>
                <div className="text-right"><div className="type-label mb-1">Quantidade adotada</div>{renderAdotada(l)}</div>
              </div>
            </Card>
          );
        })}
        {filtradas.length === 0 && <Card className="p-8 text-center text-sm text-muted-foreground">Nenhum EPI encontrado.</Card>}
      </div>

      <Card className="overflow-hidden hidden md:block">
        <div className="overflow-x-auto">
          <table className="tbl w-full">
            <thead>
              <tr>
                <th className="text-left min-w-[240px]">EPI</th>
                <th className="num">Compra sugerida</th>
                <th className="num">Quantidade adotada <span className="block text-[10px] font-normal">vai no pedido</span></th>
                <th className="num">Estoque atual</th>
                <th className="num">Cobertura</th>
                <th className="num">Consumo médio</th>
                <th className="num">Em trânsito <span className="block text-[10px] font-normal">fora do estoque físico</span></th>
                <th className="num">Necessidade</th>
                <th className="text-left">Prioridade</th>
              </tr>
            </thead>
            <tbody>
              {filtradas.map((l) => {
                const necessidade = Math.ceil(l.diario * lead.dias + l.estoqueSeg);
                return (
                <tr key={l.epi.id} className="hover:bg-muted/30">
                  <td>
                    <div className="font-medium leading-tight">{l.epi.nome}{l.epi.tamanho ? <span className="ml-1.5 text-xs font-semibold rounded bg-muted px-1.5 py-0.5">{l.epi.tamanho}</span> : null}</div>
                    <div className="text-xs text-muted-foreground">
                      {l.epi.codigo_produto ? <span className="font-mono">{l.epi.codigo_produto}</span> : <span className="italic">código não cadastrado</span>}
                      {" · "}{l.epi.categoria}
                    </div>
                  </td>
                  <td className="num">
                    {renderSugerido(l, necessidade)}
                  </td>
                  <td className="num">
                    {renderAdotada(l)}
                  </td>
                  <td className="num">
                    <StockLevel
                      atual={l.epi.estoque_atual} minimoCalc={l.minimoCalc} minimoCadastrado={l.epi.estoque_minimo}
                      nivel={l.nivel} align="right"
                    />
                  </td>
                  <td className="num"><CoverageIndicator cobertura={l.cobertura} ruptura={l.ruptura} leadDias={lead.dias} align="right" /></td>
                  <td className="num"><ConsumptionCell mensal={l.mensal} diario={l.diario} align="right" /></td>
                  <td className="num">{l.transito > 0 ? <span className="font-semibold">+{l.transito}</span> : <span className="text-muted-foreground">0</span>}</td>
                  <td className="num">
                    <MetricValue value={fmtNum(necessidade)} size="sm" align="right" sub={`${lead.dias}d + ${l.diasSeg}d seg.`} />
                  </td>
                  <td><PriorityBadge prioridade={l.prioridade} /></td>
                </tr>
                );
              })}
              {filtradas.length === 0 && <tr><td colSpan={9} className="text-center py-12 text-muted-foreground text-sm">Nenhum EPI encontrado.</td></tr>}
            </tbody>
          </table>
        </div>
      </Card>


      <Card className="overflow-hidden">
        <div className="p-4 border-b"><h2 className="font-semibold">Pedidos de compra</h2></div>
        <div className="overflow-x-auto">
          <table className="tbl w-full">
            <thead>
              <tr>
                <th className="text-left px-3 py-3">EPI</th>
                <th className="text-right px-3 py-3">Quantidade solicitada</th>
                <th className="text-left px-3 py-3">Data do pedido</th>
                <th className="text-left px-3 py-3">Previsão de recebimento</th>
                <th className="text-left px-3 py-3">Status</th>
                <th className="text-right px-3 py-3">Ações</th>
              </tr>
            </thead>
            <tbody>
              {pedidos.map((p) => (
                <tr key={p.id} className="border-t">
                  <td className="px-3 py-3">{nomeEpi(p.epi_id)}</td>
                  <td className="px-3 py-3 text-right">{p.quantidade}</td>
                  <td className="px-3 py-3">{new Date(p.data_pedido).toLocaleDateString("pt-BR")}</td>
                  <td className="px-3 py-3">{p.data_prevista ? new Date(`${p.data_prevista}T12:00:00`).toLocaleDateString("pt-BR") : "—"}</td>
                  <td className="px-3 py-3">
                    <Badge variant={p.status === "em_aberto" ? "secondary" : "outline"}>
                      {p.status === "em_aberto" ? "Em aberto" : "Recebido"}
                    </Badge>
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    {podeConfigurar && p.status === "em_aberto" && (
                      <Button size="sm" variant="outline" className="mr-2" onClick={() => receberPedido(p.id)}>
                        <Check className="h-4 w-4 mr-1" /> Receber
                      </Button>
                    )}
                    {role === "admin" && (
                      <Button size="sm" variant="ghost" onClick={() => excluirPedido(p.id)}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
              {pedidos.length === 0 && <tr><td colSpan={6} className="text-center py-10 text-muted-foreground text-sm">Nenhum pedido registrado.</td></tr>}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="overflow-hidden">
        <div className="p-4 border-b"><h2 className="font-semibold">Consumo por período</h2></div>
        <div className="overflow-x-auto">
          <table className="tbl w-full">
            <thead>
              <tr>
                <th className="text-left px-3 py-3">EPI</th>
                <th className="text-right px-3 py-3">Últimos 30 dias</th>
                <th className="text-right px-3 py-3">Últimos 90 dias</th>
                <th className="text-right px-3 py-3">Últimos 12 meses</th>
                <th className="text-right px-3 py-3">Média diária</th>
              </tr>
            </thead>
            <tbody>
              {filtradas.map((l) => (
                <tr key={l.epi.id} className="border-t">
                  <td className="px-3 py-3">{l.epi.nome}</td>
                  <td className="px-3 py-3 text-right">{l.c.d30}</td>
                  <td className="px-3 py-3 text-right">{l.c.d90}</td>
                  <td className="px-3 py-3 text-right">{l.c.d365}</td>
                  <td className="px-3 py-3 text-right">{l.diario.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      </>}
    </div>
  );
}
