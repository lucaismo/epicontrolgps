# Etapa 3 — Integração das telas ao ledger append-only ACH-02L

Ambiente: PostgreSQL local descartável (`/tmp/epi-c2-pg`, porta 55433, TCP desativado) + PostgREST 14.12 local em socket Unix.
Nenhum banco remoto foi acessado, nenhuma migration foi aplicada na Cloud e a Etapa 4 não foi iniciada.

## A. Diagnóstico inicial

Consultas a `movimentacoes` nos dois arquivos autorizados (antes):

| Arquivo | Consulta | Uso |
|---|---|---|
| `src/routes/_app/entregas.tsx:72` | `movimentacoes` + `epis(nome,codigo_produto)` + `colaboradores(nome,matricula,turno)`, `tipo=entrega`, busca por ids, ordem por data, paginação com contagem exata | Histórico de entregas |
| `src/routes/_app/colaboradores_.$id.tsx:56` | `movimentacoes` + `epis(nome,categoria,tamanho,modelo)`, por colaborador, lotes de 1000 | Histórico de EPI e cálculo de posse |

Estrutura real da visão (migration consolidada, linha 969):
`movimentacoes_vigentes WITH (security_invoker=true) AS SELECT m.* FROM movimentacoes m WHERE NOT m.eh_compensacao AND NOT EXISTS (cancelamento de m.id)`; `SELECT` apenas para `authenticated` e `service_role`.

- Colunas e tipos: idênticos aos da tabela (comprovado por comparação de catálogo no teste). Inclui `retifica_movimentacao_id`, `eh_compensacao`, `troca_de_movimentacao_id`.
- Relacionamentos: o PostgREST resolveu `epis(...)` e `colaboradores(...)` a partir da visão (comprovado por HTTP).
- RLS: `security_invoker` faz valer as políticas de `movimentacoes` e `movimentacoes_cancelamentos` do usuário da sessão.
- Retificação: a linha original recebe cancelamento com estorno; a visão mostra somente a linha nova.

Problemas e riscos encontrados:

1. **A visão não existe no banco em uso.** A migration não foi aplicada (por decisão). Uma troca direta para a visão deixaria Entregas e a ficha do colaborador com erro na operação atual. Não é incompatibilidade de estrutura da visão; é de ordem de promoção. Pergunta enviada ao Lucas, que confirmou a opção "visão, com tabela atual de reserva" (ver B).
2. Leitura bruta listaria entrega cancelada, original retificada e contaria ambas na posse depois do ledger.
3. Erros de consulta eram ignorados nas duas telas (lista vazia indistinguível de falha); a busca auxiliar e a de nomes dos responsáveis também.
4. Ordenação só por data: itens da mesma operação têm a mesma data e podiam repetir ou sumir entre páginas.
5. A ficha exibia "Nenhum EPI entregue" mesmo quando a posse era zero por devolução.

## B. Implementação

| Arquivo | Modificação | Justificativa |
|---|---|---|
| `src/lib/movimentacoes-vigentes.ts` (novo) | `consultarVigentes`, `buscarEntregasPagina`, `buscarMovimentacoesColaborador`, `calcularPosse` | Ponto único de leitura e de cálculo de posse para as duas telas; permite testar exatamente o código que as telas executam. Não havia função compartilhada de posse (o cálculo era local à ficha); foi movido, não duplicado. |
| `src/routes/_app/entregas.tsx` | Listagem passa a usar `buscarEntregasPagina`; estados de carregamento e de erro com "Tentar novamente" | Fases 2 e 5. Criação, edição e cancelamento não foram alterados. |
| `src/routes/_app/colaboradores_.$id.tsx` | Histórico e posse passam a usar `buscarMovimentacoesColaborador` e `calcularPosse`; estados de carregamento/erro; texto "Nenhum EPI em posse" | Fases 3 e 5. |
| `src/review/fixtures.ts` | Uma linha: `movimentacoes_vigentes` aponta para as mesmas linhas fictícias | Fora da lista principal. Sem isso, a tela de revisão visual `/__review/entregas` ficaria vazia (o escudo de rede responde lista vazia para relação desconhecida). Não afeta produção. |
| `src/lib/movimentacoes-vigentes.test.ts`, `database/staging/tests/run_etapa3.sh`, `database/staging/tests/etapa3_integracao.ts` (novos) | Testes | Fase 6. |

Regra de leitura (`consultarVigentes`):

- Lê `movimentacoes_vigentes`.
- Somente se o banco responder que a relação **não existe** (`PGRST205` / `42P01`) lê `movimentacoes`. Nesse estado não existem cancelamentos nem compensações gravados, portanto a tabela inteira é o estado vigente.
- Qualquer outro erro (permissão, token, rede) é propagado; nunca recorre ao histórico bruto.
- Depois que a visão respondeu uma vez na sessão, a ausência dela vira erro.

Outras mudanças: desempate por `id` na ordenação; erros da busca auxiliar e de `nomes_responsaveis` propagados.

## C. Comportamento

| Situação | Antes | Depois |
|---|---|---|
| Banco de hoje (sem ledger) | Lista e posse pela tabela | Igual (uma tentativa na visão por sessão, depois tabela) |
| Entrega cancelada (com ledger) | Continuaria listada e somando posse | Sai da lista, do histórico da ficha e da posse |
| Entrega retificada | Original e nova como duas entregas | Só a versão vigente |
| Compensação de estoque | Apareceria no histórico da ficha como "ajuste" | Não aparece |
| Falha de consulta | Lista vazia | Mensagem de erro com nova tentativa |

Cenários operacionais (HTTP real, dados sintéticos, três rodadas):

| Cenário | Resultado |
|---|---|
| Entrega normal | Aprovado |
| Entrega múltipla (3 itens) | Aprovado |
| Troca automática Luva M → Luva G (ids diferentes) | Aprovado: só a G em posse; baixa da M no histórico |
| Retificação | Aprovado: 1 linha vigente, 3 no bruto |
| Várias retificações (quantidade, depois EPI) | Aprovado: 1 linha vigente, 7 no bruto, posse só do EPI final |
| Cancelamento | Aprovado: lista e posse vazias, estoque restaurado |
| Compensação | Aprovado: nunca listada |
| Colaborador com várias entregas | Aprovado |
| Colaborador sem entregas vigentes | Aprovado: posse vazia |
| Colaboradores diferentes | Aprovado: ids da ficha = ids vigentes do colaborador |
| Entrega vinculada a troca: cancelamento | Continua bloqueado (decisão registrada) |

A posse exibida foi comparada, EPI a EPI e colaborador a colaborador, com `ach02_saldo_posse` do banco: idêntica.

## D. Testes

| Suíte | Aprovados | Reprovados |
|---|---|---|
| Novos — unitários (`src/lib/movimentacoes-vigentes.test.ts`) | 17 | 0 |
| Novos — integração HTTP, fase sem ledger (`run_etapa3.sh`) | 4 | 0 |
| Novos — integração HTTP, fase com migration consolidada | 20 | 0 |
| `bun test` completo (44 anteriores + 17 novos) | 61 | 0 |
| Build/typecheck automático do projeto | OK | — |

`run_etapa3.sh`: três rodadas consecutivas, 24/24 em cada (`EXECUTION_ETAPA3_rodada{1,2,3}.txt`). Na primeira execução houve 1 reprovação causada pela própria asserção (comparava a ordem das chaves de um objeto); corrigida a asserção, não o código.

Conferência no navegador: `/__review/entregas` com dados fictícios exibe as linhas sem erros.

Não reexecutados nesta etapa: `run_c2.sh` (308), `run_etapa2.sh` (65) e trilha SaaS (112+4) — nenhum SQL foi alterado; o hash da migration foi verificado antes e depois.

## E. Segurança e desempenho

- Visão `security_invoker`; `anon` sem leitura; `authenticated` só leitura (verificado no catálogo).
- Líder lê e não cancela (403). Usuário sem perfil recebe lista vazia por RLS. Sem sessão ou token inválido: erro 401, sem leitura do histórico bruto.
- Nenhuma consulta usa chave de serviço nem contorna RLS; tudo passa pelo cliente da sessão.
- Uma página de entregas = 1 leitura da visão + 1 de responsáveis (medido). Antes do ledger há 1 leitura extra, uma única vez por sessão.
- Atualização após criar/editar/cancelar: mantido o `invalidateQueries()` geral existente.

Pendências:

1. Telas autenticadas contra o banco em uso não foram exercitadas (sem acesso remoto nesta etapa). O caminho "sem ledger" foi validado apenas localmente, com PostgREST 14.12; a versão do ambiente real não foi verificada.
2. O filtro `NOT EXISTS` da visão por linha não foi medido com volume real.
3. Consumo, Dashboard, Relatórios e a ferramenta MCP de movimentações continuam lendo o histórico bruto (fora do escopo). Depois do ledger, mostrarão entregas canceladas e compensações até serem adaptados — a migration não deve ser promovida antes disso.
4. Mensagens das telas ainda dizem "Entrega excluída"; no ledger a entrega é cancelada e preservada. Texto não alterado (fluxo fora do escopo).
5. Quando a migration for aplicada, a reserva pela tabela pode ser removida.

## F. Integridade do escopo

Modificados: `src/routes/_app/entregas.tsx`, `src/routes/_app/colaboradores_.$id.tsx`, `src/review/fixtures.ts` (1 linha, justificada em B).
Criados: `src/lib/movimentacoes-vigentes.ts`, `src/lib/movimentacoes-vigentes.test.ts`, `database/staging/tests/run_etapa3.sh`, `database/staging/tests/etapa3_integracao.ts`, esta pasta.

- Cloud e bancos remotos: intocados.
- `0004_ach02l_ledger_consolidado.sql`: inalterada (sha256 `a75850356ac19d66faff4ca934b3c977581589850ba1b7d5511076501d72de5f` antes e depois, em cada rodada). Nada em `drizzle/migrations` ou `supabase/migrations`.
- Compras, `src/lib/consumo.ts`, Dashboard e Relatórios: sem alterações (diff vazio).

## G. Parecer técnico

**APROVADA COM RESSALVAS.**

Aprovada: os dez cenários exigidos passaram por HTTP real em três rodadas, a posse da tela coincide com a do banco e não há regressão nos testes existentes.

Ressalvas: (1) leitura de reserva pela tabela enquanto a migration não é aplicada, opção confirmada pelo Lucas, a remover após a aplicação; (2) nenhuma verificação autenticada contra o ambiente em uso; (3) demais leitores continuam no histórico bruto.
