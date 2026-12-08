# Etapa 2 — Consolidação em migration oficial

Execução exclusivamente no PostgreSQL local descartável (`/tmp/epi-c2-pg`, porta 55433, TCP desativado, banco `epi_c2_staging`). Nenhuma conexão Cloud, nenhum banco remoto, nenhum arquivo de frontend e nenhum dado da operação In-Haus foram tocados. HTTP/PostgREST não foi exercitado. A migration **não foi aplicada** em nenhum ambiente remoto.

## 1. Arquivos criados e modificados

| Arquivo | Situação |
| --- | --- |
| `database/migration_oficial/0004_ach02l_ledger_consolidado.sql` | Novo — migration consolidada (1012 linhas) |
| `database/staging/tests/run_etapa2.sh` | Novo — runner hermético da Etapa 2 |
| `database/staging/tests/test_etapa2.py` | Novo — 12 testes de consolidação |
| `database/staging/c2_corrections/etapa2/*` | Novo — este relatório e saídas das execuções |
| `AGENTS.md`, `roadmap.md` | Regra e tarefas |

Patches 01–05, testes anteriores, `run_c2.sh`, `run.sh`, `drizzle/`, `supabase/` e `src/` não foram modificados.

## 2. Migration criada e localização

`database/migration_oficial/0004_ach02l_ledger_consolidado.sql`
SHA-256 `a75850356ac19d66faff4ca934b3c977581589850ba1b7d5511076501d72de5f`

**Por que não está em `drizzle/migrations/`:** o mecanismo oficial do projeto é o Drizzle (journal `0000`–`0003`); `supabase/migrations/` é o histórico anterior. O aplicador executa todo arquivo pendente do journal na próxima alteração de banco de qualquer natureza. Colocar o arquivo lá faria com que ele fosse aplicado ao banco conectado da operação sem autorização. Por isso o arquivo fica pronto, no formato exato do aplicador (sem `BEGIN/COMMIT`, uma transação), fora das pastas lidas por ele. A promoção futura consiste em submeter o conteúdo byte a byte pelo mecanismo oficial, com autorização expressa. O journal do projeto permanece com 4 entradas (teste `test_06`).

## 3. Análise de dependências e relação patch → migration

Definições oficiais vigentes antes da consolidação:

| Objeto | Última definição oficial |
| --- | --- |
| `registrar_entrega_multipla` | `drizzle/0001_troca_mesmo_item` |
| `editar_entrega` (5 parâmetros, UPDATE no evento) | `supabase/20260731183738` |
| `excluir_entrega` (DELETE do par) , `excluir_inventario` | `supabase/20260708134400` |
| `registrar_entrega_atomica`, `finalizar_inventario`, `registrar_entrada_estoque` | `supabase/20260604003355` |
| `aplicar_movimentacao_estoque` / `trg_aplicar_movimentacao` | `supabase/20260604003334` — preservados sem alteração |
| `app_auth.has_role(uuid, app_role)` | `supabase/20260527012010` — preservada |

Os patches não foram concatenados. Cada função aparece **uma única vez**, na versão final:

| Seção | Origem | Conteúdo | O que foi descartado por estar superado |
| --- | --- | --- | --- |
| 0 | nova | Pré-condições com falha fechada (substituem as guardas de socket/porta locais) | — |
| 1 | patch 01 | Revogação de `registrar_entrega_atomica`; `registrar_entrada_estoque` com identidade da sessão | `excluir_entrega` do patch 01 (ainda com DELETE) — superada pela seção 4 |
| 2 | patch 02 | Grants de `epis` (lista de colunas editáveis) e revogação de INSERT em `movimentacoes` | — |
| 3 | patch 04 | Sentinela de itens de inventário, `finalizar_inventario`, `excluir_inventario` | `finalizar_inventario` do patch 03 — superada (o 04 já contém a autoria do 03) |
| 4 | patch 05 | Ledger append-only, cancelamentos, retificações, view, vínculo de troca, B10 e B04 | `registrar_entrega_multipla` do patch 03 — superada (o 05 já contém a autoria do 03) |

O patch 03 inteiro fica, portanto, representado pelas seções 3 e 4. Ordem de dependência preservada: grants (2) antes da revogação total do ledger (4); colunas e tabela antes das funções; funções antes dos triggers; triggers antes da view e dos grants finais.

Diferenças textuais em relação aos patches (todas fora dos corpos de função):

1. Guardas de ambiente local removidas; pré-condições novas no lugar.
2. Proprietário das funções: `lovable` fixo → papel que aplica a migration, que precisa ser o dono das tabelas operacionais (verificado na seção 0).
3. `REVOKE ALL` em `movimentacoes_cancelamentos` antes do `GRANT SELECT`, para o resultado não depender de privilégios padrão do ambiente.
4. `BEGIN/COMMIT` removidos.

**Prova de equivalência:** o dump de schema do banco com a migration consolidada é idêntico, linha a linha, ao do banco com os patches 01–05 aplicados em sequência (`test_01`): corpos de funções, triggers, índices, constraints, policies, view e ACLs.

## 4. Funções e triggers

| Objeto | Ação |
| --- | --- |
| `editar_entrega(uuid,uuid,integer,timestamptz,text)` | **Removida**; substituída pela versão de 6 parâmetros (`p_colaborador_id DEFAULT NULL`), compatível com a chamada atual. Não resta sobrecarga antiga (`test_07`) |
| `excluir_entrega(uuid,uuid)` | Substituída: cancelamento por satélite + compensação; sem DELETE |
| `registrar_entrega_multipla`, `registrar_entrega_atomica` | Substituídas (B10/B04); assinaturas e retornos iguais |
| `registrar_entrada_estoque`, `finalizar_inventario`, `excluir_inventario` | Substituídas; assinaturas iguais |
| `trg_aplicar_movimentacao` e triggers de auditoria | Preservados |
| `trg_validar_inventario_item_status` | Novo (patch 04) |
| 8 funções `ach02_*` e 8 triggers ACH-02L | Novos (patch 05) |
| Tabela `movimentacoes_cancelamentos`, 3 colunas em `movimentacoes`, 4 índices, view `movimentacoes_vigentes` | Novos (patch 05) |

Nenhuma função do schema `public` contém `DELETE FROM` ou `UPDATE` sobre `movimentacoes` ou `movimentacoes_cancelamentos` (`test_07`).

## 5. Grants, owners e policies resultantes

- `anon`, `authenticated`, `service_role`: sem INSERT/UPDATE/DELETE/TRUNCATE/TRIGGER/REFERENCES em `movimentacoes` e `movimentacoes_cancelamentos`, por tabela e por coluna (`test_08`). SELECT preservado para `authenticated` e `service_role`; `anon` sem leitura do satélite e da view.
- `epis`: `authenticated` só atualiza as 11 colunas do formulário; `estoque_atual` não é editável diretamente.
- EXECUTE (`test_09`): `authenticated` executa as seis RPCs públicas; `anon` nenhuma; `registrar_entrega_atomica` fechada para `anon` e `authenticated`; as 9 funções internas (8 `ach02_*` + sentinela do inventário) não são executáveis por nenhum papel REST.
- Policy única nova: `ach02_cancelamentos_leitura` (SELECT para os quatro perfis). RLS ativa no satélite. Nenhuma policy existente alterada.
- Owner das 16 funções envolvidas = owner de `movimentacoes` (`test_10`).

## 6. SECURITY DEFINER e search_path

| Funções | SECURITY DEFINER | search_path |
| --- | --- | --- |
| `editar_entrega`, `excluir_entrega`, `ach02_*` (6 de 8) | sim | `pg_catalog, pg_temp` |
| `ach02_tipo_estorno`, `ach02_item_base` | não (puras) | `pg_catalog, pg_temp` |
| `trg_validar_inventario_item_status` | sim | `pg_catalog, public, pg_temp` |
| `registrar_entrega_multipla`, `registrar_entrega_atomica`, `registrar_entrada_estoque`, `finalizar_inventario`, `excluir_inventario` | sim | `public` (como validado nas etapas anteriores) |

Todas as 16 têm `search_path` explícito. Identidade por `auth.uid()` e autorização por `app_auth.has_role` preservadas; `p_usuario` continua sem efeito.

## 7. Preservação de B10 e B04

Os corpos das funções são idênticos aos aprovados na Etapa 1 (dump idêntico) e a suíte da Etapa 1 foi reexecutada **sobre o banco criado pela migration consolidada**: 28 de 28, incluindo listas invertidas, 50 sessões reais, salvaguarda `40001`, vínculo `troca_de_movimentacao_id`, herança em retificação, item-base com tamanhos diferentes, não reutilização da troca, bloqueio contextual de trocas legadas e bloqueio do cancelamento de entrega vinculada. A migration não grava nenhuma linha no ledger (`test_12`): nenhum vínculo inferido, nenhum registro histórico alterado.

## 8. Resultado de cada suíte (execução desta etapa)

| Suíte | Banco | Resultado |
| --- | --- | --- |
| `run_etapa2.sh` — consolidação (`test_etapa2.py`) | migration consolidada | 12 / 12 |
| `run_etapa2.sh` — ACH-02L (`test_ach02_ledger.py`) | migration consolidada | 25 / 25 |
| `run_etapa2.sh` — Etapa 1 (`test_etapa1.py`) | migration consolidada | 28 / 28 |
| **`run_etapa2.sh` total** | | **65 / 65, três rodadas seguidas** |
| `run_c2.sh` (sem alterações) — C2.3–C2.6 255 + ACH-02L 25 + Etapa 1 28 | patches de staging | **308 / 308** |
| `run.sh` — trilha SaaS, inclui `test_concurrency.py` | trilha SaaS | 112 + 4 de concorrência |
| `bun test` | — | 44 / 44 |

Os 255 testes C2.3–C2.6 verificam estágios intermediários (alguns exigem o DELETE legado anterior ao patch 05) e por isso só podem rodar na sequência de patches. A cobertura deles sobre a migration consolidada vem da identidade de schema entre os dois bancos.

## 9. Aplicação em banco local limpo

`run_etapa2.sh`, no mesmo cluster descartável:

- **Fase A** — referência: migrations oficiais + patches 01–05, cada um aplicado duas vezes.
- **Fase B** — banco recriado do zero; migrations `0000`–`0003` aplicadas pelo aplicador oficial (`drizzle-kit migrate`, em cópia descartável do diretório, conexão fixa no socket local); em seguida a consolidada como `0004`. Registro: 4 → 5 entradas.
- **Reaplicação pelo aplicador:** nenhuma mudança; continua com 5 entradas; schema idêntico (`test_02`).
- **Reexecução direta do SQL:** idempotente; schema idêntico (`test_03`).
- **Papel que não é dono das tabelas:** rejeitado na seção 0, nenhum efeito (`test_04`).
- **Fase C** — banco limpo com privilégios padrão amplos para os papéis REST: resultado idêntico (`test_05`).

Log do servidor durante as suítes da Etapa 2: nenhum deadlock, statement timeout ou lock timeout novo (`test_z2`).

## 10. Bancos remotos

Nenhum banco remoto foi acessado ou alterado. Os runners descartam todas as variáveis de conexão, usam somente socket Unix local com TCP desativado e validam o destino antes de qualquer escrita. Nenhuma ferramenta de migration ou consulta Cloud foi chamada. O cluster local foi parado e removido ao final de cada rodada.

## 11. Pendências técnicas

1. **Proprietário no ambiente real não verificado.** A migration exige que o papel aplicador seja o dono das tabelas. Isso precisa ser conferido por leitura antes de qualquer aplicação; se não valer, a migration aborta sem efeito.
2. **Remoção da sobrecarga antiga de `editar_entrega`** é um `DROP FUNCTION`; o mecanismo oficial pode pedir confirmação específica no momento da aplicação.
3. **Telas ainda leem o histórico bruto.** Aplicar esta migration antes da adaptação das telas faria entregas canceladas e compensações aparecerem em listas, posse e consumo. A ordem de promoção deve considerar isso.
4. HTTP/PostgREST e dados reais não exercitados; as 995 trocas legadas não foram lidas.
5. `registrar_entrega_atomica` não grava vínculo em troca explícita (inalterado desde a Etapa 1).
6. Regra contextual de trocas legadas usa igualdade exata de data/hora (inalterado).

## 12. Divergências entre staging e migrations oficiais

- O staging trata `supabase/migrations` + `drizzle/migrations` como base e empilha patches; o mecanismo oficial é só o journal Drizzle.
- Os patches fixavam o papel `lovable` e guardas de socket; nada disso existe fora do ambiente local.
- Os patches 01 e 03 redefinem funções que os patches 04 e 05 redefinem de novo; a consolidada mantém só a versão final.
- As migrations oficiais ainda contêm `UPDATE`/`DELETE` em `movimentacoes` (`editar_entrega`, `excluir_entrega`); a consolidada substitui ambas e remove a sobrecarga antiga.
- `test_ach02_ledger.py` reaplica o patch 05 de staging durante seus testes de reexecução; sobre o banco consolidado isso passou sem divergência.
- **Ambiente:** nesta sessão os binários do PostgreSQL só funcionam quando o diretório real deles vem antes no PATH. `run_etapa2.sh` resolve isso sozinho; `run_c2.sh` e `run.sh`, mantidos sem alteração, foram executados com esse PATH.
