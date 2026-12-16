import { TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Aviso de falha na leitura do consumo: nunca apresentar a falha como consumo zero. */
export function FalhaConsumo({ onRetry, tentando = false, children }: { onRetry: () => void; tentando?: boolean; children?: React.ReactNode }) {
  return (
    <div role="alert" className="flex flex-col gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-start gap-3">
        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
        <div className="min-w-0">
          <div className="font-semibold text-destructive">Não foi possível carregar o consumo.</div>
          <div className="text-muted-foreground">{children ?? "Os valores que dependem do consumo não estão sendo exibidos."}</div>
        </div>
      </div>
      <Button variant="outline" size="sm" className="shrink-0" disabled={tentando} onClick={onRetry}>
        {tentando ? "Tentando…" : "Tentar novamente"}
      </Button>
    </div>
  );
}
