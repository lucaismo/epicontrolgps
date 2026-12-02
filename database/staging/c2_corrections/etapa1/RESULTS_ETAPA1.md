# Etapa 1 — B10 (concorrência) e B04 (vínculo das trocas)

Execução exclusivamente no PostgreSQL local descartável (`/tmp/epi-c2-pg`, porta 55433, TCP desativado, banco `epi_c2_staging`), pelo runner hermético `database/staging/tests/run_c2.sh`. Nenhuma conexão Cloud, nenhuma migration oficial, nenhum arquivo de frontend e nenhum dado da operação In-Haus foram tocados. HTTP/PostgREST não foi exercitado.

## 1. Arquivos alterados

| Arquivo | Alteração |
| --- | --- |
| `database/staging/c2_corrections/05_ledger_append_only.sql` | Correções B10 e B04 (504 → 738 linhas) |
| `database/staging/tests/test_etapa1.py` | Novo: 28 testes + demonstração "antes" |
| `database/staging/tests/run_c2.sh` | Duas chamadas novas (demonstração antes do patch 05; suíte depois) |
| `database/staging/c2_corrections/etapa1/*` | Resultados antes/depois e evidências |
| `AGENTS.md`, `roadmap.md` | Regras e tarefas |

Os patches C2 01–04 e os testes existentes não foram modificados.

## 2. Funções e triggers modificados (todos dentro do patch 05)

- `registrar_entrega_multipla` — pré-locks ordenados, posse lida sobre eventos vigentes, `RETURNING id` da troca gravado em `troca_de_movimentacao_id` da nova entrega (NULL sem substituição). Assinatura, retorno, owner, ACL e `search_path` preservados.
- `registrar_entrega_atomica` — somente os dois pré-locks (colaborador, EPIs em ordem de UUID). Regras e contrato inalterados. Neste estágio nenhum papel REST possui EXECUTE.
- `ach02_validar_evento` (trigger `ach02_evento_insert`) — removida a exigência `troca.epi_id = NEW.epi_id`; acrescentadas: troca com colaborador não nulo, entrega diferente da própria troca e, para vínculo novo, mesma data/hora da operação e mesmo item-base. Mantidas: tipo `troca`, não compensação, não cancelada, mesmo colaborador, unicidade do vínculo, herança obrigatória em retificações.
- `ach02_exigir_folha` — bloqueio de trocas sem vínculo passou de "qualquer troca do colaborador" para contextual (seção 6).
- `editar_entrega`, `excluir_entrega` — nova guarda: a posse vigente do colaborador naquele EPI não pode ficar negativa.
- Novos helpers não expostos: `ach02_item_base(text,text)` e `ach02_saldo_posse(uuid,uuid)`.

Nenhum trigger, tabela, coluna, índice, policy ou grant novo.

## 3. Ordem global de locks

```text
inventário:  itens (id ASC) -> cabeçalho            (escritas de item / exclusão)
             cabeçalho -> EPIs divergentes (UUID ASC) (finalização)
entregas:    colaborador(es) (UUID ASC) -> EPIs (UUID ASC) -> evento -> cancelamento
```

| Rotina | Locks, na ordem |
| --- | --- |
| `registrar_entrega_multipla` | colaborador → EPIs do pedido ∪ EPIs em posse vigente do colaborador (UUID ASC) |
| `registrar_entrega_atomica` | colaborador → EPI novo e EPI devolvido (UUID ASC) |
| `editar_entrega` | colaboradores origem/destino (UUID ASC) → EPIs antigo/novo (UUID ASC) → evento |
| `excluir_entrega` | colaborador → EPI → evento |
| `finalizar_inventario` | cabeçalho → EPIs divergentes (UUID ASC) |
| `excluir_inventario` | itens (id ASC) → cabeçalho; não trava EPI |
| `registrar_entrada_estoque` | um único EPI (pelo trigger) |
| `trg_aplicar_movimentacao` | `FOR UPDATE` no EPI do evento — sempre já travado pela própria transação |

Por que não há ciclo: (a) só as rotinas de entrega travam colaborador, e sempre antes de qualquer EPI; (b) as rotinas de inventário nunca travam colaborador e as de entrega nunca travam inventário; (c) EPIs, único recurso comum a todas, são sempre adquiridos em UUID crescente. O conjunto de EPIs da entrega múltipla é fechado antes do primeiro lock: os candidatos à substituição automática só podem ser EPIs com posse vigente positiva, e a posse fica estável depois do lock do colaborador. Se mesmo assim a rotina precisasse de um EPI fora do conjunto, ela aborta com `40001` em vez de travar fora de ordem.

O pré-lock sugerido (colaborador + EPIs do pedido) não bastaria sozinho: os EPIs baixados pela substituição automática também são travados pelo trigger e precisaram entrar no conjunto ordenado.

## 4. Vínculo troca → entrega (B04)

Sequência real produzida pela RPC (teste `test_02`): colaborador com Camisa M recebe Camisa G.

```text
troca    id=T  epi=Camisa M  qtd=1  troca_de_movimentacao_id=NULL
entrega  id=E  epi=Camisa G  qtd=1  troca_de_movimentacao_id=T
retificação de E -> E' : retifica_movimentacao_id=E, troca_de_movimentacao_id=T (herdado)
```

Entrega sem substituição: `troca_de_movimentacao_id` NULL. Outro item da mesma categoria não é substituído (regra de negócio existente) e a entrega segue sem vínculo, com a observação de inconsistência já existente.

## 5. Decisões que alteram comportamento (para sua validação)

1. A posse usada pela entrega múltipla passou a ignorar entregas canceladas e compensações. Sem isso, uma entrega cancelada geraria a baixa de um EPI que o colaborador não tem mais.
2. Retificar ou cancelar uma entrega cuja posse já foi baixada por evento posterior é rejeitado (`23514`). Antes isso era impedido apenas por acidente, pelo bloqueio geral de trocas sem vínculo.
3. O cancelamento de entrega vinculada a uma troca continua bloqueado (`23514`, "exige conciliação"), como no patch homologado. O cancelamento conjunto (entrega + troca) não foi implementado: é uma decisão de regra, não uma correção.

## 6. Trocas legadas sem vínculo

Nenhum registro histórico é lido para gravação: nenhum UPDATE, nenhum vínculo inferido, nenhum UUID alterado (testes `test_10`, e `test_13` da suíte ACH-02L sobre todo o histórico anterior ao patch).

Uma troca vigente sem vínculo bloqueia (`P0002`, com o UUID da troca na mensagem) somente a entrega — ou um ancestral dela na cadeia de retificação — com a qual pode estar relacionada:

- mesma data/hora do mesmo colaborador (a entrega pode ser a metade nova da troca); ou
- mesmo EPI do mesmo colaborador, com a troca na mesma data ou depois (a troca pode ter baixado essa entrega).

As demais entregas do colaborador, inclusive novas entregas do mesmo EPI, podem ser retificadas e canceladas.

## 7. Testes

| Suíte | Antes | Depois |
| --- | --- | --- |
| C2.3–C2.6 (`run_c2.sh`) | 255 | 255 |
| ACH-02L (`test_ach02_ledger.py`, sem alterações) | 25 | 25 |
| Etapa 1 (`test_etapa1.py`) | — | 28 |
| **Total `run_c2.sh`** | **280** | **308** |
| Trilha SaaS (`run.sh`, inclui `test_concurrency.py`) | 112 + 4 | 112 + 4 |
| `bun test` | 44 | 44 |

`test_c2_inventory.py` (21) roda dentro de `run_c2.sh`. A rodada completa foi repetida três vezes seguidas, todas com 308 aprovados.

## 8. Concorrência — resultado individual

| Cenário | Resultado |
| --- | --- |
| ANTES (RPC C2.5): `[A,X,B]` × `[B,Y,A]` com intercalação forçada | **Deadlock 40P01 reproduzido** em toda rodada; nada persistido |
| c01 — o mesmo cenário depois da correção | Aprovado: sem deadlock, 6 entregas, estoque exato |
| c02 — `[A,B]` × `[B,A]` disparadas juntas, 25 rodadas | Aprovado: 100 entregas, 0 erro |
| c03 — mesmo colaborador, duas entregas simultâneas | Aprovado: segunda esperou; 2 trocas, cada uma com sua entrega; posse final 1 |
| c04 — colaboradores diferentes, mesmo EPI | Aprovado: serializado; estoque −3 |
| c05 — último item (2 sessões e 10 sessões) | Aprovado: um vencedor; demais "Estoque insuficiente"; estoque 0 |
| c06 — entrega múltipla × edição (duas ordens) | Aprovado: edição tardia de entrega já baixada rejeitada `23514` |
| c07 — entrega múltipla × cancelamento (duas ordens) | Aprovado: sem baixa de posse cancelada; cancelamento tardio rejeitado `23514` |
| c08 — entrega `[B,A]` × finalização de inventário (duas ordens) | Aprovado: estoque = base + ajuste − entrega |
| c09 — `registrar_entrega_atomica` com pares invertidos, 20 rodadas | Aprovado (executado como proprietário local) |
| c10 — 50 sessões reais, 10 colaboradores, listas de 2–5 EPIs em ordem aleatória | Aprovado: 50 commits, estoque exato, posse 1 por EPI entregue |
| z1 — invariantes globais | Aprovado: nenhuma posse negativa, nenhum estoque negativo, toda troca automática com exatamente uma entrega vigente |
| z2 — log do servidor durante a suíte | Aprovado: 0 deadlock, 0 statement timeout, 0 lock timeout novos |

Bloqueios comprovados por `pg_blocking_pids()` em terceira conexão; PIDs e locks em `EVIDENCE_ETAPA1.jsonl`. O único `deadlock detected` do log de cada rodada é o da demonstração "antes".

## 9. Classificação

- **B10: aprovado nos cenários previstos**, no banco local.
- **B04: aprovado** quanto ao vínculo, à validação e à proteção contextual das trocas legadas, no banco local.

## 10. Pendências e limitações

- Nada foi validado por HTTP/PostgREST nem com dados reais; as 995 trocas reais não foram lidas.
- O frontend continua lendo o histórico bruto e não foi alterado (etapa posterior).
- Cancelamento conjunto de entrega vinculada: aguardando decisão (item 5.3).
- `registrar_entrega_atomica` não grava vínculo quando a devolução é uma troca explícita; essas entregas caem na regra contextual de troca sem vínculo.
- A regra contextual usa igualdade exata de data/hora; uma troca legada gravada com horário diferente da entrega correspondente só é capturada pelo critério de mesmo EPI ou pela guarda de posse.
- A ordem de locks vale para as rotinas inspecionadas; escritas diretas privilegiadas fora delas não são cobertas.
- Nenhuma migration oficial foi criada. O patch 05 continua exclusivo do runner local.
