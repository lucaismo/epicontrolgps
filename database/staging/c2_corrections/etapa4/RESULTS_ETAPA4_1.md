# Etapa 4.1 — Serviço de consumo no ledger ACH-02L

Ambiente: PostgreSQL local descartável (socket `/tmp/epi-c2-pg`, porta 55433, TCP desativado) e PostgREST local em socket Unix. Somente dados sintéticos. Nenhum banco remoto foi acessado.

## 1. Diagnóstico do serviço

`src/lib/consumo.ts` tem uma única consulta de consumo: `fetchEntregasDesde(desdeIso)`. Ela lia a tabela `movimentacoes` diretamente (`tipo = 'entrega'`, `data_movimentacao >= desde`, ordenada por data e id, paginada de 1000 em 1000).

Com o ledger, a tabela passa a guardar também a entrega cancelada, a original de cada retificação e as compensações. As compensações são `ajuste_entrada` e já ficavam fora pelo filtro de tipo; as entregas canceladas e as originais retificadas **continuariam contando como consumo**. Esse era o defeito.

O restante do arquivo (`fetchPaginado`, rótulos de tipo, tamanhos) não consulta movimentações por conta própria e não foi alterado.

O serviço não tem filtro por colaborador nem por tipo de EPI: ele devolve as entregas do período e quem chama agrupa por `epi_id`. Esse contrato foi mantido.

## 2. Arquivos alterados

| Arquivo | Alteração |
|---|---|
| `src/lib/consumo.ts` | `fetchEntregasDesde` passa a ler pelas movimentações vigentes |
| `src/lib/consumo.test.ts` | novo — 12 testes unitários |
| `database/staging/tests/etapa4_1_integracao.ts` | novo — 18 testes por HTTP local |
| `database/staging/tests/run_etapa4_1.sh` | novo — executor hermético (cópia do da Etapa 3, apontando para o teste acima) |
| `database/staging/c2_corrections/etapa4/*` | relatório e evidências |
| `roadmap.md` | pendências |

Nenhum helper compartilhado foi alterado: `src/lib/movimentacoes-vigentes.ts` foi apenas importado.

## 3. Consultas e cálculos adaptados

- A consulta passa por `consultarVigentes` (Etapa 3): lê `movimentacoes_vigentes`; usa `movimentacoes` somente quando o banco responde que a visão não existe (`PGRST205` / `42P01`); qualquer outro erro é propagado. A regra de vigência não foi duplicada — vem da visão.
- Filtros, ordenação (data, depois id) e paginação são os mesmos de antes.
- Acréscimo: a consulta pede também o `id` e descarta uma linha que reapareça entre páginas, para que cada movimentação entre uma única vez. O `id` não é devolvido; o formato de retorno (`epi_id`, `quantidade`, `tipo`, `data_movimentacao`) é idêntico.
- Assinatura pública preservada: o segundo parâmetro (cliente de leitura) é opcional e só é usado pelos testes.

Nenhuma fórmula foi alterada.

## 4. Regras de negócio preservadas

- Consumo = somente movimentações do tipo `entrega` (trocas, devoluções, avarias, ajustes e entradas não contam).
- Troca automática: a entrega do EPI anterior e a do novo são duas saídas reais de estoque e contam uma vez cada; a baixa (`troca`) do anterior não conta. Vale para EPIs de ids diferentes.
- Consumo histórico não é posse: uma entrega depois devolvida ou trocada continua sendo consumo.
- Cancelamento de entrega vinculada a troca segue bloqueado (não alterado).

## 5. Testes executados e resultados

| Suíte | Resultado |
|---|---|
| `bun test src/lib/consumo.test.ts` | 12/12 |
| `bun test src/lib/movimentacoes-vigentes.test.ts` (dependência direta) | 17/17 |
| `run_etapa4_1.sh` — banco sem ledger (reserva) | 5/5 em três rodadas |
| `run_etapa4_1.sh` — banco com a migration consolidada (visão) | 13/13 em três rodadas |

Cobertura pedida: entrega normal; entrega cancelada; retificação de quantidade e de EPI em sequência; compensação; troca automática entre EPIs diferentes; múltiplas entregas; filtro por período (limite incluído); período vazio; leitura pela visão; leitura pela reserva. Também: igualdade com a soma das entregas vigentes calculada no banco; independência da ordem; mais de 1000 linhas; erros de sessão, token e permissão propagados sem reserva e sem lista vazia; perfil sem acesso recebe vazio pela visão.

A suíte geral do projeto não foi executada (não houve alteração que a exigisse). A compilação automática do projeto passou após a alteração.

Evidências: `EXECUTION_ETAPA4_1_rodada{1,2,3}.txt`, `BUN_TEST_ETAPA4_1.txt`.

## 6. Problemas encontrados

1. **Efeito sobre módulos fora do escopo, sem alterar seus arquivos.** `fetchEntregasDesde` é usada também por Compras (`compras.tsx`) e pelo cálculo de métricas (`use-epi-metrics.ts`, que alimenta Dashboard, EPIs e Planejamento por tamanho). Com o ledger ativo, esses números de consumo passam a excluir entregas canceladas e originais retificadas automaticamente. Hoje (sem ledger) nada muda. Esses módulos não foram editados nem testados nesta etapa.
2. Uma asserção fraca no primeiro rascunho do teste de reserva sem sessão foi corrigida antes das três rodadas registradas.

## 7. Limitações e pendências

- Não exercitado com login no ambiente em uso nem com dados reais.
- Dashboard e Relatórios têm consultas próprias à tabela de movimentações (fora de `consumo.ts`) e continuam lendo o histórico bruto; idem a consulta por MCP. Enquanto isso, com o ledger ativo, a tela de Consumo e essas telas podem divergir.
- A memória de qual fonte respondeu vale por sessão do navegador: se a migration for aplicada com alguém já usando o sistema, essa pessoa segue na tabela até recarregar a página (comportamento herdado da Etapa 3).
- Filtros por colaborador e por tipo de EPI não existem no serviço; continuam sendo feitos por quem o chama.

## 8. Alterações remotas

Nenhuma. Nenhum banco remoto ou operacional foi acessado; nenhuma migration foi criada, movida ou aplicada; `0004_ach02l_ledger_consolidado.sql` permaneceu inalterada (sha256 `a75850356ac19d66faff4ca934b3c977581589850ba1b7d5511076501d72de5f`, conferido pelo executor); nenhuma tabela, trigger, policy ou permissão foi alterada; nenhuma publicação foi feita.

## 9. Parecer técnico

**APROVADA COM RESSALVAS** — o serviço atende às regras nos dois bancos locais; as ressalvas são o efeito indireto sobre Compras e métricas (item 6.1) e a ausência de verificação com login e dados reais.
