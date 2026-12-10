- Technical: /__review renders real screens with local fixtures via a fetch shield active only on /__review paths; why: lets visual review run without auth or real data.

- Query keys live in src/lib/query-keys.ts and global QueryClient defaults in QUERY_DEFAULTS; why: one source for cache identity and conservative defaults that per-query options override.
- AuthProvider clears the whole Query cache on SIGNED_OUT or user switch; why: prevents one user's data showing to the next on a shared terminal.
- SaaS phase-1 SQL lives in database/staging outside auto-applied migration paths; why: protects the connected In-Haus database while isolated PostgreSQL/Supabase staging validation is pending.

- Dashboard-specific visual refinements use `.dashboard-view` scoped typography and existing semantic tokens; why: preserve presentation on other operational screens.
- Dashboard opts into query-error reporting in useEpiMetrics and gates indicators on every source dependency; why: distinguish unavailable data from legitimate zero without changing other consumers' behavior.

- C2 containment SQL stays in database/staging/c2_corrections and runs only through the hermetic local runner with a fixed Unix socket, TCP disabled and SQL target guards; why: prevent accidental writes to the connected operational database.
- C2 table-boundary patches revoke both table and column grants, allow only the existing EPI edit payload, and abort on inherited write privileges; why: table revocation alone cannot remove independent column or inherited access.
- ACH-02L runs after the unchanged C2 suites in the hermetic runner, uses the verified local definer owner, and compares schema against temporary canonical objects; why: preserve C2 evidence while rejecting schema drift without touching Cloud.
- ACH-02L cancels through a satellite and stock-triggered compensations, rectifies through an immutable parent link, and fails closed only for an unlinked exchange related to the delivery being changed (same collaborator and instant, or same EPI at or after it) or when possession would turn negative; why: preserve ledger events without guessing historical associations or freezing unrelated deliveries.
- Delivery RPCs lock collaborators by UUID, then every EPI they can touch (requested plus currently held) by UUID, before inserting movements; inventory locks header then EPIs by UUID; why: one global order removes lock cycles.
- Automatic substitution stores the write-off's UUID in the new delivery's troca_de_movimentacao_id; a new link requires same collaborator, same operation timestamp and same base item, and possession is read from non-cancelled, non-compensation events; why: a deterministic pair instead of timestamp guessing.
- The consolidated ACH-02L migration lives in database/migration_oficial, never in drizzle/migrations or supabase/migrations, until its application is authorized; why: the applier runs every pending journal file on the next database change, which would reach the operational database.
- Entregas and the collaborator page read movements only through src/lib/movimentacoes-vigentes.ts, which queries the effective-movements view and falls back to the raw table solely on a relation-not-found error; why: one tested reader that works before and after the ledger migration and never hides a permission error behind raw history.
