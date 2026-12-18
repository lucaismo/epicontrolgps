# Etapa 4.3 — Dashboard, Relatórios, MCP e falha de leitura do consumo

Execução exclusivamente local (PostgreSQL descartável em `/tmp/epi-c2-pg`, socket Unix, TCP desativado, PostgREST local em socket Unix, dados sintéticos). Nada foi aplicado ou consultado em ambiente remoto. A migration `0004` não foi alterada (sha256 `a75850356ac19d66faff4ca934b3c977581589850ba1b7d5511076501d72de5f`, conferido a cada rodada). Nenhuma migration nova, nenhuma mudança de estrutura, nenhum deploy.

## 1. Arquivos

| Arquivo | Situação | O que mudou |
| --- | --- | --- |
| `src/lib/movimentacoes-vigentes.ts` | alterado | três leituras novas sobre o leitor existente: `buscarMovimentacoesPeriodo`, `buscarEvolucaoEstoque`, `listarMovimentacoesRecentes` |
| `src/lib/evolucao-estoque.ts` | novo | cálculo da evolução retirado do Dashboard, separando barras (vigentes) e saldo (histórico físico) |
| `src/routes/_app/dashboard.tsx` | alterado | as duas consultas próprias usam as leituras acima; nenhuma mudança visual |
| `src/routes/_app/relatorios.tsx` | alterado | movimentações do período pela leitura vigente; mesmas colunas, período e exportações |
| `src/lib/mcp/tools/list-movimentacoes.ts` | alterado | lê as vigentes com o mesmo cliente do usuário; descrição atualizada |
| `src/hooks/use-epi-metrics.ts` | alterado | expõe `consumoIndisponivel` e `recarregarConsumo` |
| `src/components/FalhaConsumo.tsx` | novo | aviso de falha com "Tentar novamente" |
| `src/routes/_app/compras.tsx`, `src/routes/_app/epis.tsx`, `src/components/PlanejamentoTamanho.tsx` | alterados | exibem a falha em vez de consumo zero |
| `src/lib/evolucao-estoque.test.ts` | novo | 14 testes unitários |
| `database/staging/tests/run_etapa4_3.sh`, `etapa4_3_integracao.ts` | novos | runner hermético e testes por HTTP local |
| `AGENTS.md`, `roadmap.md` | atualizados | regra de leitura e pendências |

Fórmulas de consumo, estoque e compras (`estoque-calc.ts`, `consumo.ts`) não foram alteradas.

## 2. Correções

**Dashboard — indicadores do período** (entregas, custo, consumo por categoria, movimentação por EPI, ranking por colaborador, entregas recentes): passam a ler as movimentações vigentes. Entrega cancelada e original de retificação não contam; a compensação de estoque não aparece como entrada do EPI.

**Dashboard — evolução de seis meses**: duas leituras com papéis diferentes.
- Barras de entradas e saídas: movimentações vigentes.
- Linha de saldo: histórico físico completo da tabela, incluindo a entrega cancelada (que baixou o estoque na data dela) e a compensação (que o devolveu na data do cancelamento). A visão não substitui essa leitura.
- Sem o ledger as duas listas são a mesma e o resultado é idêntico ao anterior.

**Relatórios**: o relatório de movimentações (Excel, PDF e relatório geral) lista uma linha por movimentação vigente. Filtro de mês/ano, colunas, ordenação, nome do responsável e arquivos exportados preservados.

**MCP** (`list_movimentacoes`): mesma autenticação e mesmo cliente com o token do usuário; a visão é `security_invoker`, então as regras de acesso do usuário continuam valendo. Filtros `tipo`, `since` e `limit` preservados; desempate por `id` acrescentado à ordenação.

**Falha de leitura do consumo**:
- Compras: sem consumo lido, a tela mostra o aviso e não exibe a tabela de planejamento; as quantidades a solicitar não são mais preenchidas com zero enquanto o consumo não chega.
- Planejamento por tamanho: mesmo aviso no lugar da tabela.
- EPIs: aviso no topo; colunas Consumo e Cobertura e o cartão "Ruptura no ciclo" mostram "—"; a situação do estoque continua visível pelo mínimo cadastrado, com essa informação no aviso.
- Se já havia uma leitura bem-sucedida e só a atualização falhou, os valores anteriores permanecem com aviso de que são da última leitura.
- Em todos os casos há "Tentar novamente".

## 3. Testes

| Conjunto | Resultado |
| --- | --- |
| Unitários novos (`evolucao-estoque.test.ts`) | 14/14 |
| `bun test src/lib` (regressão: leitor, consumo, motor, sinais etc.) | 94/94 |
| HTTP local sem ledger (banco como o atual) | 14/14 em 3 rodadas |
| HTTP local com a migration consolidada | 16/16 em 3 rodadas |
| Equivalência entre as duas fases (10 grupos de indicadores) | idêntica em 3 rodadas |
| Navegador, ambiente de revisão com dados fictícios | Dashboard e Relatórios carregam; falha simulada em EPIs, Compras e Planejamento por tamanho mostra o aviso e "Tentar novamente" recupera |
| Verificação automática de tipos e build | OK |

Cobertura dos itens pedidos, com eventos gravados pelas RPCs reais e valores esperados calculados à mão:

1. Entregas normais: quantidade, custo e categoria por período.
2. Cancelamentos: entrega de 9 cancelada não entra em entregas, custo, categoria, ranking, relatório nem MCP.
3. Retificações: entrega de 2 corrigida para 8 aparece uma vez, com 8.
4. Compensações: não viram entrada no ranking por EPI nem linha no relatório ou no MCP; pelo histórico bruto o mês teria 22 entregas em vez de 11 e 6 movimentações em vez de 4.
5. Trocas automáticas: a baixa do tamanho anterior aparece uma vez e não conta como entrega.
6. Estoque físico: variação do saldo por mês igual a `[0, 0, 0, −5, −27, +7]` com o ledger; lendo só as vigentes o mês da entrega cancelada daria −16. Histórico físico completo soma exatamente a variação do estoque.
7. Indicadores do Dashboard: barras da evolução `saídas [0,0,0,5,11,7]`, `entradas [0,0,0,0,0,30]`.
8. Relatórios: linhas, colunas, dados do EPI e do colaborador, ordenação, sem ids repetidos.
9. MCP: conteúdo, limite, ordem, filtro de data; sem sessão a consulta falha e não recorre à tabela.
10. Falha de leitura: as leituras do Dashboard, da evolução e do consumo propagam o erro.

Evidências: `EXECUTION_ETAPA4_3_rodada1..3.txt`, `BUN_TEST_ETAPA4_3.txt`.

## 4. Pendências e limitações

- Nada foi exercitado com login no ambiente em uso nem com dados reais; lá a visão ainda não existe e as telas seguem lendo a tabela, como hoje.
- Os indicadores do período do Dashboard são calculados dentro da tela; o teste por HTTP repete as mesmas somas sobre as linhas lidas, e a tela foi conferida só com dados fictícios, sem cancelamentos.
- A ferramenta MCP foi testada pela função de leitura com token de usuário no PostgREST local; o servidor MCP em si não foi iniciado. Só o papel administrador sintético foi usado.
- Relatório "EPIs críticos" e o resumo de estoque do MCP continuam comparando com o mínimo cadastrado, e o Consumo mensal ainda mostra "Sem entregas" quando a leitura falha: fora do escopo desta etapa.
- Com o banco atual, uma entrega excluída desaparece do histórico; por isso, sem o ledger, o saldo dos meses passados continua como é hoje. A diferença entre as fases no saldo é esperada.
- Durante a primeira rodada, uma reprovação causada por erro do próprio cenário de teste deixou o banco local aberto: o encerramento herdado do runner anterior não parava o cluster em caso de falha. O banco foi parado e apagado, e o runner da 4.3 foi corrigido. Os runners das etapas 3, 4.1 e 4.2 têm o mesmo comportamento e não foram alterados.

## 5. Parecer técnico

**APROVADA COM RESSALVAS.** Dashboard, Relatórios e MCP respeitam o ledger nas duas situações do banco (com e sem a migration), o saldo físico preserva as compensações, e a falha de leitura do consumo não é mais apresentada como zero. As ressalvas são as do item 4, em especial a ausência de conferência com login e dados reais.
