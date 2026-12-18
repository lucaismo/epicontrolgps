# Roadmap — Fase 1 SaaS

- [x] Preparar migrations isoladas de organizações, memberships e tenant nas nove tabelas operacionais.
- [x] Implementar backfill por identidade de banco, bloqueios de transição e finalização reconciliada.
- [x] Implementar vínculo entrega/troca e RPCs com tenant e locks canônicos, preservando assinaturas.
- [x] Montar PostgreSQL local descartável e testes automatizados de segurança, concorrência, estoque e posse.
- [x] Registrar resultados, arquivos e pendências exclusivas de Supabase staging; confirmar que In-Haus não foi alterada.

## Evolução visual do Dashboard

- [x] Refinar hierarquia, indicadores, prioridades e gráficos sem mudar cálculos ou consultas.
- [x] Executar testes aplicáveis: 44 testes aprovados; compilação de módulos verificada pelo Vite e build automático aprovado às 10:05:08 UTC.
- [x] Verificar Dashboard autenticado com dados reais em desktop, notebook e mobile (conta do Lucas, sem erros).

## Estados dos indicadores do Dashboard

- [x] Substituir valores transitórios por carregamento e diferenciar falhas, sem mudar fórmulas ou consultas.
- [x] Validar carregamento, sucesso com dados reais, zero e falhas controladas em desktop (1440), notebook (1024) e celular (375); 36 testes de regressão aprovados.

## C2.3 — Etapa 1 exclusivamente local

- [x] Criar runner C2 com lista de permissões e validação de socket, porta, diretório e banco.
- [x] Conter as três RPCs críticas sem alterar regras de movimentação ou grants gerais.
- [x] Executar 20 testes locais aprovados de autorização, spoofing, contratos e triggers; registrar resultados e pendências externas em c2_corrections/RESULTS.md.

## C2.4 — Etapa 2 exclusivamente local

- [x] Restringir UPDATE de EPIs às colunas do payload existente e revogar INSERT direto em movimentações.
- [x] Comprovar compatibilidade de RPCs/triggers, privilégios efetivos, reaplicação e isolamento: 26 testes novos e regressão C2.3 aprovados.
- [x] Registrar relatório de privilégios, resultados, incompatibilidades e limitações em c2_corrections/RESULTS_C2_4.md sem alterar a operação In-Haus.

## C2.5 — Privilégios SECURITY DEFINER e Etapa 3
- [x] Parte A: owner não superuser simulado (com e sem BYPASSRLS)
- [x] Etapa 3: identidade/autoria por auth.uid() em registrar_entrega_multipla e finalizar_inventario
- [x] Regressões das Etapas 1 e 2 após a Etapa 3
- [x] Etapa 4 local: suíte existente de inventário reexecutada com 21 testes aprovados como baseline antes do ACH-02L.

## ACH-02L — implementação exclusivamente local
- [x] Materializar patch 05 append-only, cancelamentos, retificações e privilégios no staging hermético.
- [x] Integrar e executar 25 testes ACH-02L aprovados, incluindo três cenários de 50 sessões reais, após 255 execuções C2 aprovadas.
- [x] Entregar SQL completo e resultados reais com limitações em RESULTS_ACH02L.md, sem acesso à nuvem ou à operação In-Haus.

## Etapa 1 — B10 e B04, exclusivamente local
- [x] Registrar a rodada anterior às correções: 280 testes no runner C2, 112 + 4 na trilha SaaS, 44 em bun test.
- [x] B10: ordem global de locks em registrar_entrega_multipla e registrar_entrega_atomica; deadlock da versão anterior reproduzido e eliminado.
- [x] B04: vínculo troca -> entrega, validação por item-base e proteção contextual das trocas legadas.
- [x] 28 testes novos aprovados; 308 no runner C2 em três rodadas seguidas; regressões aprovadas; resultados em c2_corrections/etapa1/RESULTS_ETAPA1.md.
- [x] Cancelamento de entrega vinculada a troca: decisão do Lucas — permanece bloqueado.

## Etapa 2 — consolidação em migration oficial, exclusivamente local
- [x] Análise de dependências entre patches 01–05 e migrations oficiais.
- [x] Migration consolidada em database/migration_oficial, sem aplicação remota.
- [x] Validação local: schema idêntico ao staging; 65 testes sobre a consolidada em três rodadas; 308 no run_c2.sh; resultados em c2_corrections/etapa2/RESULTS_ETAPA2.md.
- [ ] Aplicação em ambiente remoto: aguarda autorização expressa do Lucas.

## Etapa 3 — telas de Entregas e ficha do colaborador no ledger, exclusivamente local
- [x] Diagnóstico da visão movimentacoes_vigentes e das consultas das duas telas.
- [x] Leitura e posse pelas movimentações vigentes, com reserva pela tabela enquanto a visão não existe.
- [x] 17 testes unitários e 24 de integração HTTP local em três rodadas; resultados em c2_corrections/etapa3/RESULTS_ETAPA3.md.
- [x] Leitura de reserva pela tabela enquanto a visão não existe: confirmada pelo Lucas.
- [x] Consumo: tratado na Etapa 4.1.

## Etapa 4.1 — serviço de consumo no ledger, exclusivamente local
- [x] fetchEntregasDesde lê as movimentações vigentes, com a mesma reserva da Etapa 3.
- [x] 12 testes unitários e 18 por HTTP local em três rodadas; resultados em c2_corrections/etapa4/RESULTS_ETAPA4_1.md.
- [x] Compras e indicadores dependentes: tratados na Etapa 4.2.

## Etapa 4.2 — Compras, EPIs, Planejamento por tamanho e indicadores do Dashboard, exclusivamente local
- [x] Diagnóstico: nenhum arquivo de aplicação precisou mudar; o motor de estoque recebe só entregas vigentes.
- [x] 7 testes unitários do motor e 29 por HTTP local em três rodadas, com resultados idênticos nos dois bancos; resultados em c2_corrections/etapa4/RESULTS_ETAPA4_2.md.
- [x] Etapa 4.3 e falha de leitura do consumo: tratadas abaixo.

## Etapa 4.3 — Dashboard, Relatórios, MCP e falha de leitura do consumo, exclusivamente local
- [x] Dashboard (período e evolução), Relatórios e consulta MCP leem as movimentações vigentes; o saldo da evolução usa o histórico físico completo.
- [x] Compras, EPIs e Planejamento por tamanho mostram falha de leitura com "Tentar novamente" em vez de consumo zero.
- [x] 14 testes unitários novos, 30 por HTTP local + equivalência em três rodadas, verificação das telas no ambiente de revisão; resultados em c2_corrections/etapa4/RESULTS_ETAPA4_3.md.
- [ ] Aplicação da migration em ambiente remoto e conferência com login e dados reais: aguardam autorização expressa do Lucas.

## Apontamentos de segurança (17 selecionados em 17/12)
- [x] Buscas do MCP (colaboradores e EPIs): texto digitado não altera mais as condições da busca.
- [ ] 14 apontamentos de permissão no banco (entregas, exclusão de entrega, entrada de estoque, finalização de inventário, autoria, nomes de responsáveis, pedidos de compra): exigem alterar funções e permissões no banco em uso; aguardam autorização expressa do Lucas. Correções das funções já validadas localmente nos patches C2 01, 03 e 04.
- [ ] Consulta "existe administrador?" da tela de entrada: usada antes do login para liberar o primeiro cadastro; aguarda decisão do Lucas.
