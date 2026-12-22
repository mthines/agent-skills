<!-- intent:v1 -->
Done when: the primary key of the orders table is swapped.
Door: one-way:irreversible — a primary key swap rewrites a constraint production reads.
- AC-1 [data:db/migrations/00133_swap_pk.sql]{db/migrations/**} Orders are keyed by the new id — proof: test `pnpm test:db`
<!-- /intent -->
