# Etapa 4.2 — Compras e indicadores dependentes do ledger ACH-02L

Ambiente: PostgreSQL local descartável (socket `/tmp/epi-c2-pg`, porta 55433, TCP desativado) e PostgREST local em socket Unix. Somente dados sintéticos. Nenhum banco remoto foi acessado.

## 1. Diagnóstico

Quem usa `fetchEntregasDesde` (`src/lib/consumo.ts`):

| Ponto | Uso |
|---|---|
| `src/routes/_app/compras.tsx` | entregas dos últimos 365 dias → `agregarConsumo` → `calcularLinha` por EPI ativo |
| `src/hooks/use-epi-metrics.ts` | a mesma leitura (mesma chave de cache `compras-movs`) → `metricaDe(epi)` |
| `src/routes/_app/consumo.tsx` | matriz EPI × mês (validada na Etapa 4.1) |

Quem usa `useEpiMetrics`: Dashboard (`metricaDe`, `lead`, `pedidos`, `entregas365`), EPIs (`metricaDe`, `lead`), Planejamento por tamanho (`metricaDe`), Consumo mensal (janelas 30/90/365).

Todos os números de reposição saem de um único motor, `src/lib/estoque-calc.ts` (`agregarConsumo`, `consumoDiario`, `calcLeadTime`, `calcularLinha`). A única entrada desse motor que vem de movimentações é a lista devolvida por `fetchEntregasDesde`; as demais são `epis.estoque_atual`, `estoque_minimo`, `dias_seguranca`, `pedidos_compra` em aberto e `compras_config`.

Consultas próprias ao histórico bruto nesses fluxos:

- Compras, EPIs, Planejamento por tamanho, `use-epi-metrics.ts`: **nenhuma**.
- Dashboard: **duas**, em `src/routes/_app/dashboard.tsx` — `dashboard-movs` (linha 90) e `dashboard-evolucao` (linha 106). Pertencem à Etapa 4.3 e não foram alteradas.

**Arquivos que precisam de alteração nesta etapa: nenhum arquivo de aplicação.** A correção da Etapa 4.1 já entrega consumo vigente a todos esses módulos; nenhuma fórmula estava incompatível com as regras.

## 2. Arquivos alterados

| Arquivo | Situação |
|---|---|
| `src/lib/estoque-calc.test.ts` | novo — 7 testes unitários do motor (não havia teste direto dele) |
| `database/staging/tests/etapa4_2_integracao.ts` | novo — testes por HTTP local |
| `database/staging/tests/run_etapa4_2.sh` | novo — executor hermético (cópia do da Etapa 4.1, mais a comparação entre as duas fases) |
| `database/staging/c2_corrections/etapa4/*ETAPA4_2*` | relatório e evidências |
| `roadmap.md` | pendências |

Não alterados: `src/lib/consumo.ts`, `src/lib/estoque-calc.ts`, `src/lib/movimentacoes-vigentes.ts`, `src/hooks/use-epi-metrics.ts`, todas as telas, a migration consolidada.

## 3. Componentes validados

O teste de integração faz, por HTTP, as mesmas leituras de `compras.tsx` / `use-epi-metrics.ts` (configuração de compras, EPIs ativos, entregas de 365 dias pelo serviço real, pedidos de compra) e chama as funções reais do motor. Isso cobre o cálculo de:

- **Compras:** consumo 30/90/365, consumo diário, estoque disponível (atual + em trânsito), cobertura, compra sugerida, prioridade, mínimo, período sem reposição e datas de pedido/recebimento.
- **Dashboard:** somente os indicadores que vêm de `metricaDe`/`lead` (zerados, críticos, abaixo do mínimo, ruptura no ciclo) e a entrada `entregas365` dos sinais operacionais.
- **EPIs:** nível, mínimo efetivo, cobertura e ruptura por EPI.
- **Planejamento por tamanho:** consumo 90 dias, cobertura, compra sugerida e prioridade por EPI de cada tamanho.

As telas não foram renderizadas contra o banco local: o que foi exercitado é a leitura e o cálculo que elas usam, não a montagem visual (filtros, ordenação e agrupamento de exibição).

## 4. Cálculos preservados ou corrigidos

Nenhum cálculo foi alterado. Fórmulas conferidas e mantidas:

- consumo diário = 90 dias ÷ 90; sem consumo em 90 dias, 30 dias ÷ 30; senão 365 dias ÷ 365;
- compra sugerida = máx(0, teto(diário × período sem reposição + diário × dias de segurança − (estoque + em trânsito)));
- mínimo operacional = teto(diário × (período sem reposição + 7)); sem consumo, o mínimo cadastrado;
- em trânsito = somente pedidos `em_aberto`;
- período sem reposição = dias até o próximo dia de pedido + dias até o recebimento seguinte.

Parâmetros (dia de pedido 20, dia de recebimento 10, 7 dias do mínimo, dias de segurança por EPI) inalterados.

## 5. Resultados dos testes

| Suíte | Resultado |
|---|---|
| `bun test src/lib/estoque-calc.test.ts` | 7/7 |
| regressões diretas (`consumo`, `movimentacoes-vigentes`, `sinais-operacionais`, `inteligencia-operacional`, `inteligencia-integracao`) | 59/59 |
| `run_etapa4_2.sh` — banco sem ledger (reserva) | 14/14 em três rodadas |
| `run_etapa4_2.sh` — banco com a migration consolidada (visão) | 15/15 em três rodadas |
| equivalência entre as duas fases | 12 EPIs idênticos, três rodadas |

Cenários pedidos: 1 consumo normal; 2 entrega cancelada; 3 entrega retificada (quantidade e troca de EPI em sequência); 4 compensação (fase com ledger); 5 troca automática entre EPIs de ids diferentes; 6 períodos distintos (10, 60 e 200 dias; só consumo antigo); 7 estoque abaixo do mínimo; 8 estoque suficiente; 9 sugestão de compra pelo consumo vigente, com pedidos em aberto e recebidos; 10 planejamento por tamanho (Camisa M → Camisa G).

Comparação com o banco: janelas de consumo, estoque, em trânsito, disponível, compra sugerida e mínimo foram recalculados em SQL diretamente no banco local e são iguais aos dos módulos, nas duas fases. Na fase com ledger, o mesmo SQL sobre o histórico bruto dá consumo maior (12, 10 e 9 onde os módulos usam 3, 8 e 0), o que confirma que canceladas e originais retificadas ficaram de fora.

A suíte geral e os runners de banco das etapas anteriores não foram executados (nenhum arquivo deles foi alterado). A compilação automática é conferida no encerramento.

Evidências: `EXECUTION_ETAPA4_2_rodada{1,2,3}.txt`, `BUN_TEST_ETAPA4_2.txt`.

## 6. Comparação entre os dois cenários de banco

Os mesmos eventos foram gravados pelas RPCs reais em cada fase, em EPIs e colaboradores próprios da fase. Consumo 30/90/365, consumo diário e mensal, estoque, em trânsito, disponível, cobertura, estoque de segurança, compra sugerida, prioridade, mínimo e nível saíram **idênticos** para os 12 EPIs.

- Sem ledger: a visão não existe, o serviço lê a tabela; cancelar apaga e editar altera a linha, então a tabela já é o estado vigente.
- Com ledger: o serviço lê só a visão; a tabela bruta não é consultada.
- Sem sessão, a leitura falha nas duas fases; não vira consumo zero nem cai na reserva.

## 7. Divergências encontradas

1. **Dashboard, com o ledger ativo, mistura duas fontes.** Os cartões de estoque e ruptura usam consumo vigente; "entregas do período", custo, consumo por categoria, ranking por EPI/colaborador e a evolução de 6 meses leem o histórico bruto e contariam a entrega cancelada e a original retificada. Hoje, sem ledger, não há diferença. Não alterado (Etapa 4.3).
2. **Evolução do estoque no Dashboard precisa das compensações.** Esse gráfico reconstrói saldo físico; as compensações (`ajuste_entrada`) fazem parte do saldo. Trocar essa consulta para a visão vigente distorceria o gráfico. Na 4.3 as duas consultas do Dashboard pedem tratamentos diferentes.
3. **Falha de leitura vira "sem consumo" em Compras, EPIs e Planejamento por tamanho.** `fetchEntregasDesde` propaga o erro corretamente, mas essas telas usam `movs = []` como padrão e não olham o estado de erro: se a leitura falhar, mostram consumo zero e compra sugerida zero. Só o Dashboard trata o erro. É anterior ao ledger e independe dele; não corrigido por estar fora do escopo.
4. Durante a execução, uma rodada foi interrompida pelo reinício do ambiente e deixou o banco local descartável aberto; ele foi parado e apagado pelo caminho fixo antes das três rodadas registradas. O primeiro rascunho dos dados de exemplo tinha um sufixo no nome que impedia o reconhecimento da troca de tamanho; corrigido no teste, sem tocar a aplicação.

## 8. Pendências para a Etapa 4.3

- `dashboard.tsx:90` (`dashboard-movs`): entregas do período, custo, categoria e rankings — devem ler entregas vigentes.
- `dashboard.tsx:106` (`dashboard-evolucao`): saldo físico — precisa do histórico com compensações; decidir a fonte por indicador.
- `relatorios.tsx:124` e `src/lib/mcp/tools/list-movimentacoes.ts:21`: histórico bruto.
- Item 7.3 (falha de leitura tratada como consumo zero): aguarda decisão.
- Nada foi exercitado com login no ambiente em uso nem com dados reais.

## 9. Integridade do escopo

- `src/lib/consumo.ts` não foi modificado.
- `0004_ach02l_ledger_consolidado.sql` inalterada (sha256 `a75850356ac19d66faff4ca934b3c977581589850ba1b7d5511076501d72de5f`, conferido pelo executor em cada rodada).
- Nenhuma migration criada, movida ou aplicada; nenhuma estrutura, permissão ou parâmetro alterado.
- Fluxo de entregas, Relatórios, MCP e consultas próprias do Dashboard intocados; nenhuma mudança visual.
- Nenhum banco remoto ou operacional acessado; o teste recusa qualquer pedido de rede fora do socket local. Nenhuma publicação.

## 10. Parecer técnico

**APROVADA COM RESSALVAS** — Compras, EPIs, Planejamento por tamanho e os indicadores do Dashboard que usam o serviço compartilhado calculam sobre entregas vigentes, com resultados iguais nos dois bancos e iguais ao cálculo direto no banco local, sem alterar código de aplicação. Ressalvas: as telas não foram renderizadas contra o banco local nem usadas com login e dados reais; o Dashboard segue com duas consultas no histórico bruto (7.1, 7.2); falha de leitura aparece como consumo zero em três telas (7.3).
