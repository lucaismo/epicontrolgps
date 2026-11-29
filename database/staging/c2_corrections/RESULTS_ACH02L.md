# ACH-02L — implementação e validação exclusivamente local

## Escopo e arquivos

Arquivos de implementação:
- `database/staging/c2_corrections/05_ledger_append_only.sql` — SQL integral do patch, fora de migrations automáticas.
- `database/staging/tests/test_ach02_ledger.py` — testes transacionais e concorrentes específicos do ACH-02L.
- `database/staging/tests/run_c2.sh` — integração após a execução integral das suítes C2.3–C2.6.

Documentação auxiliar: `AGENTS.md`, `roadmap.md` e este relatório.
Nenhum arquivo em `src/`, `supabase/migrations/`, `drizzle/migrations/` ou de configuração da nuvem foi alterado.

## Decisões técnicas

1. `movimentacoes_cancelamentos` conserva as sete colunas canônicas: `id`, `movimentacao_id`, `natureza`, `compensacao_mov_id`, `motivo`, `cancelado_por`, `cancelado_em`. Usa enum, PK, duas unicidades, três CHECKs e exatamente duas FKs para `movimentacoes(id)` com `ON DELETE RESTRICT`.
2. `movimentacoes` recebe `retifica_movimentacao_id`, `eh_compensacao NOT NULL DEFAULT false` e `troca_de_movimentacao_id`. Os dois vínculos possuem FK `RESTRICT`. O índice parcial de retificação é único; os de troca e compensação são não únicos, conforme a definição canônica. O índice de cancelamento é único e não parcial.
3. Sentinelas rejeitam UPDATE/DELETE por linha e TRUNCATE por instrução no ledger e no satélite, inclusive quando a instrução é emitida pelo proprietário local. O proprietário/superusuário continua sendo uma fronteira de confiança: pode administrar ou desabilitar triggers, portanto não se afirma blindagem contra esse administrador.
4. Dois constraint triggers `AFTER INSERT DEFERRABLE INITIALLY DEFERRED` validam cancelamentos e compensações nos dois sentidos. Compensação órfã, tipo/EPI/quantidade/colaborador/autoria incompatíveis e cancelamento de uma compensação são rejeitados no fechamento da transação.
5. Matriz física: entrega → ajuste_entrada; entrada_estoque → ajuste_saida; ajuste_entrada → ajuste_saida; ajuste_saida → ajuste_entrada. Matriz neutra: avariado, descarte, troca, perda e roubo. Não se introduz `devolucao_normal` nas regras novas; registros legados permanecem preservados.
6. A view `movimentacoes_vigentes` usa `security_invoker=true`, exclui originais cancelados e compensações, e respeita a RLS do chamador. O ledger físico retém todos os eventos originais.
7. `editar_entrega` possui uma única assinatura de seis parâmetros. Os cinco nomes históricos são preservados; `p_colaborador_id uuid DEFAULT NULL` é opcional. A assinatura de cinco argumentos é removida sem CASCADE. SQL com os cinco parâmetros nomeados resolve na nova função; isso não é prova de roteamento HTTP.
8. Edição insere estorno tipado, cancelamento e nova entrega ligada ao pai. Cancelamento insere estorno e satélite. Nenhuma das duas RPCs faz UPDATE/DELETE em movimentações nem atualiza saldo por fora do trigger de estoque existente. Falha de estoque desfaz todos os eventos e auditorias da operação.
9. Identidade/autoria provêm de `auth.uid()`, com autorização por `app_auth.has_role`. Edição admite admin/técnico/almoxarife; cancelamento exige admin. O parâmetro legado `p_usuario` não autoriza nem determina autoria. Mudança de destinatário exige colaborador ativo.
10. Locks das duas RPCs seguem colaboradores por UUID → EPIs por UUID → movimentação → cancelamento. A movimentação é relida após os locks; evento cancelado/intermediário não pode ser operado novamente. Troca estrutural é conservada em retificação sem mudança de EPI/destinatário; cancelamento de entrega vinculada é rejeitado.
11. Fail-closed do legado: qualquer troca sem associação estrutural do colaborador bloqueia cancelamento/retificação. Não há associação por timestamp, texto, categoria ou coincidência de EPI. Esta contenção pode bloquear uma entrega que não participou da troca: é uma limitação deliberada, não uma reconstrução do histórico.
12. O bootstrap real cria o proprietário local `lovable`, não `postgres`. O patch verifica essa identidade e seu modelo de execução antes de remover escrita direta das roles REST, incluindo service_role; EXECUTE nas duas RPCs e SELECT permanecem. A execução com service_role e usuário autorizado é testada sem grant de escrita em tabelas. Helpers não são expostos.
13. Grants por tabela e coluna são removidos; privilégios herdados incompatíveis abortam. RLS existente não é desabilitada. Objetos de SECURITY DEFINER são qualificados por schema e usam `search_path=pg_catalog,pg_temp`.
14. Idempotência é validada por efeitos e catálogo. Uma referência temporária compila os defaults e CHECKs canônicos. FKs são inspecionadas separadamente, com aliases de coluna explícitos em unnest e comparação de nomes como text[]. Divergências de colunas, enum, FKs, índices, triggers e contratos causam aborto.

## Resultados reais

Execução final de `bash database/staging/tests/run_c2.sh`: exit code **0**, em 29/11/2026. PostgreSQL **17.12**; servidor iniciado às **02:34:47 UTC** e encerrado às **02:35:31 UTC**. O cluster foi descartado.

- **255 execuções C2.3–C2.6 aprovadas**, antes de aplicar o patch. São regressões legadas, não prova do ACH-02L.
- Patch 05 aplicado duas vezes consecutivas com sucesso.
- **25 testes ACH-02L aprovados em 10,386 segundos**, depois do patch. Total do runner: **280 execuções**, sem falhas ou testes pulados.
- Na última instância: **0 deadlocks, 0 statement timeouts e 0 lock timeouts**, verificados no log do servidor desde a última inicialização.

| Testes ACH-02L | Resultado comprovado |
|---|---|
| 01–03 | Perfis autorizados, identidade ausente, spoofing, destinatário inexistente/inativo e troca para ativo |
| 04–06 | Cancelamento gera uma compensação, atualiza estoque e registra autoria/auditoria; órfã/incompatível aborta o COMMIT e reverte estoque |
| 07–08 | Cadeia A→B→C preserva originais; versões canceladas/intermediárias e duplicações são rejeitadas sem novo efeito |
| 09–10 | Estoque insuficiente causa rollback integral; troca legada sem vínculo falha fechada |
| 11–13 | UPDATE/DELETE/TRUNCATE rejeitados; escrita de roles REST, inclusive service_role, bloqueada; snapshot histórico pré-patch preservado |
| 14–16 | Quatro compensações físicas e cinco anulações neutras verificadas; estorno de saldo consumido rejeitado |
| 17–20 | Entrada e inventário funcionam após patch; reaplicação sem mudança de dados; drift de default rejeitado; linhagem/troca inválidas e banco fora da lista rejeitados |
| 21–22 | Duas sessões reais: edição→cancelamento e cancelamento→edição; perdedor recebe 23514, sem segundo efeito |
| 23 | **50 PIDs distintos**, transferências cruzadas de colaboradores/EPIs, **50 commits**, estoque **[9933,9949] → [9933,9949]**, 50 versões vigentes |
| 24 | **50 PIDs distintos**, cancelamento vence: **1 commit + 49 rejeições 23514**, estoque **9931 → 9933**, um único cancelamento |
| 25 | **50 PIDs distintos**, edição vence: **1 commit + 49 rejeições 23514**, estoque **9931 → 9930**, uma única retificação |

Provas exportáveis neste mesmo diretório:
- `EXECUTION_ACH02L.txt` — saída integral do runner final, incluindo avisos e 13 resumos de suítes.
- `POSTGRES_FINAL_ACH02L.txt` — recorte integral do servidor da última inicialização até o encerramento, sem seleção de mensagens por resultado.
- `EVIDENCE_ACH02L.jsonl` — cinco cenários com PIDs, `pg_blocking_pids`, locks, SQLSTATE e saldos observados.

O log de servidor original em /tmp é **cumulativo**: contém 96 timeouts de tentativas anteriores que falharam. O resumo C2 impresso no stdout usa esse arquivo cumulativo e preserva essa contagem; ela não representa a instância final. A checagem de zero acima usa exclusivamente o recorte iniciado às 02:34:47 UTC, exportado separadamente. Não se afirma que todas as tentativas passaram.

## Falhas corrigidas durante a execução

- A primeira tentativa falhou porque PostgreSQL não permite FKs de tabela temporária para permanente. A comparação temporária passou a cobrir colunas/PK/UNIQUE/CHECK, e as FKs são inspecionadas diretamente no catálogo.
- A segunda tentativa encontrou ambiguidade sintática de CASE dentro de IF em PL/pgSQL. As expressões CASE foram parentizadas.
- A terceira tentativa aplicou o patch, mas falhou na reaplicação: os constraint triggers acrescentam entradas `pg_constraint.contype='t'`. Essas entradas agora são validadas pelo bloco de triggers, não comparadas como PK/UNIQUE/CHECK.
- A quarta tentativa aprovou os testes funcionais, mas falhou em dois observadores de 50 sessões: `pg_blocking_pids` pode informar um waiter anterior como soft blocker. O harness agora observa o primeiro waiter antes de enfileirar os demais 48, mantendo todas as 50 operações enviadas antes do primeiro COMMIT. As rejeições e verificações de estoque não foram relaxadas. O teardown da tentativa falha reteve sessões até statement_timeout; esses timeouts foram mantidos no log acumulado.
- Todas essas tentativas ocorreram no cluster descartável; o runner encerrou e removeu o cluster após cada falha. Não houve continuação silenciosa nem remoção de testes C2.

## Limitações e fronteiras da entrega

- PostgREST não está instalado nesta trilha. Os testes de acesso são SQL real com SET LOCAL ROLE/claims, RLS e ACL, não HTTP nem validação de JWT assinado. A compatibilidade REST do payload de cinco parâmetros continua pendente de ambiente local independente com PostgREST.
- Não houve alteração de frontend nem dos consumidores legados: telas/relatórios ainda não usam a view de vigentes. `registrar_entrega_multipla` continua sendo a versão C2.5, que lê o ledger físico e não cria os novos vínculos de troca. Essa integração deve ser tratada antes de qualquer adoção operacional; não está homologada por esta entrega.
- Os testes concorrentes provam os cenários executados das duas RPCs revisadas, não ausência universal de deadlocks em todas as RPCs legadas ou em qualquer carga possível.
- O seed é sintético. A ausência de backfill é comprovada nos registros locais; não houve leitura das 995 trocas reais nem reprodução de dados In-Haus.
- O harness compartilhado de sessões psql emite ResourceWarning sobre pipes não fechados em C2 e ACH-02L. Os avisos são preservados no log, não suprimidos e não confundidos com aprovação de testes que falharam.
- Esta entrega não autoriza publicação, migração da operação, ativação multiempresa ou onboarding de outras organizações.

## Salvaguardas

Não houve conexão ao banco operacional In-Haus nem ao banco em nuvem, e nenhum deles foi alterado. SQL e fixtures foram executados exclusivamente em `epi_c2_staging`, socket `/tmp/epi-c2-pg`, porta 55433, diretório fixo e `listen_addresses=''`. O runner elimina variáveis/credenciais ambientais, rejeita parâmetros de conexão e valida o servidor antes de criar o banco. Nenhuma migration foi criada em diretório autoaplicado. Nenhum .env, token, chave ou credencial compõe os entregáveis.
