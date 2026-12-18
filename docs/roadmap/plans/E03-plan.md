# E03 implementation plan: data platform and pipeline

**Status:** decisions D1–D10 accepted as recommended (2026-12-18) · **Epic:** [E03](../epics/E03-data-platform-pipeline.md) · **Starts from:** `roadmap/E01-integration` (see [progress](../progress.md))

## Prerequisites

1. **npm install must work** (fix the npm registry or token in `~/.npmrc`). E03 needs `kysely`, `pg`, `pg-boss`, `@aws-sdk/client-s3`, and `decimal.js` (already needed by E01-T4). Until the install works, nothing can be typechecked or tested and every task stops at `implemented`.
2. **`roadmap/E01-integration`** merged and type-checking. The E01 branches disagree on shared types (`Check.sources` is `string[]` on one branch and `SourceRef[]` on another; one has `priceToleranceRsd: number`, another `priceTolerancePara: Minor`). Hand-written database types would be wrong before the merge is settled.
3. **Step 0, a small E01 follow-up (S):**
   - Add `source: SourceRef` to `Sale`, `Purchase` and `Cost`, plus a domain helper `spanRef(rows)`.
   - In `analytics.ts` and `planning.ts`, replace `ref(FILES.x, row.line)` with `row.source` or `spanRef(rows)`.
   - `src/data/load.ts` builds the same file refs as today, so the pinned strings don't change.
   - Add `paymentMethod` to `Sale` (from the `nacin_placanja` column), needed for the card 313.710 / cash 219.410 control totals.

   Without this step, rows loaded from the database can't cite database rows.

## Decisions (accepted 2026-12-18; the accepted option is in bold)

| # | Decision | Recommendation | Reason |
|---|---|---|---|
| D1 | Accept [ADR 002](../decisions/002-pg-boss.md) (pg-boss) | **Accept**, pinning the current major version | Transactional enqueue, retries and dead letters with no Redis. At about 20k jobs a day it's far below Postgres limits. |
| D2 | Tool for [ADR 007](../decisions/007-migrations.md) | **Kysely plus its built-in Migrator.** Migrations are `.ts` files that only run raw SQL, each with `up` and `down`. Table types are written by hand in `packages/db/src/schema.ts`; no codegen. | One dependency covers migrations and typed queries. Row-level-security policies and triggers stay plain SQL, and `SET LOCAL` works in `db.transaction()`. Hand-written types can use `Minor` and `Decimal`, which codegen would produce as `string`. |
| D3 | Postgres locally and in tests | **docker compose** (`postgres:17` and `minio`). Tests create a fresh database per test file from a migrated template (`CREATE DATABASE … TEMPLATE`). CI uses the same image as a service container. | No extra dependency, the setup is the same locally and in CI, and template databases make tests fast. |
| D4 | Object storage locally | **MinIO** through `@aws-sdk/client-s3`. The bucket has versioning and object lock enabled; the app user can only put and get. | The same S3 API runs on AWS later, so it doesn't depend on ADR 001 or OQ-34. |
| D5 | How document downloads are served | **The API streams the bytes:** `GET /documents/:id/content` checks permissions, then reads from S3. No presigned S3 URLs for now. | Presigned S3 URLs are bearer tokens, so they can't meet "unusable by another tenant's session". Streaming does, with less code. |
| D6 | Outbox | **pg-boss is the only outbox.** Jobs go in with `boss.send(…, { db: trx })` in the same transaction. `domain_event` is history only; no relay process reads it. | Avoids two outbox mechanisms. |
| D7 | Where the purchase register and actual costs live (`nabavne_cene.csv`, `troskovi.csv`) | **Add `purchase_register_line` and `operating_cost` to schema v1.** Both are imported from CSV, keep source row numbers, and are marked "until E09 or E15 derive purchases from confirmed receipts". | Neither the analytics `Dataset` nor `MatchInput.priceLines` can be built from the database without them. Invoice 02 has register lines but no documents, so it can't be rebuilt from receipts. |
| D8 | The payer's bank account | **Add `company_bank_account`**, shaped like `supplier_bank_account`. | `MatchInput.payer` and the payment orders in E13 need it. |
| D9 | How a span of database rows is cited (e.g. `promet…csv:12..980 (55 rows)`) | **Keep the span form.** Use `{kind:'row', table:'pos_receipt_line', id:'<first>..<last> (n rows)'}` with `documentId` set to the POS import's document. | A ref per row would mean thousands of refs per figure. The pinned `formatRef` strings survive. |
| D10 | Which case state list to use (E03-T4 lists 12 states; E10 and architecture §2 list 14) | **Use the E10 transition table.** Leave out the two rows E10 leaves open: re-matching an `accepted_in_sef` case, and whether a rejected approval may move a case to `held`. | E10 is the most detailed source; the open rows need a product decision. |

## Tasks

### E03-T1: Schema v1 and migrations (L)

**Files:**
- `docker-compose.yml` at the root.
- `packages/db/migrations/0001_roles … 0009_grants_triggers`.
- In `packages/db/src/`:
  - `migrate.ts`
  - `schema.ts`
  - `client.ts` (type parsers)
  - `tx.ts` (`withTenant(orgId, fn)`, `withAdmin(fn)`)
  - `codec.ts` (jsonb ↔ `Minor` / `Decimal` / `SourceRef`)
  - `import/*`
- `scripts/seed-demo.ts`, which reuses the mappers in `src/data/load.ts` and calls `import/*`.

**Design:**
- **Roles.** `stockmind_owner` owns the tables and runs migrations. `stockmind_app` has DML grants only and no `BYPASSRLS`. `stockmind_support` is created now; its use is audited in E04.
- **Every tenant table:**
  - has `org_id uuid not null` and `unique (org_id, id)`;
  - uses **composite foreign keys** `(org_id, parent_id)`, so one org can't link to another org's rows;
  - has `ENABLE` + `FORCE ROW LEVEL SECURITY`;
  - has one policy: `org_id = nullif(current_setting('app.org_id', true), '')::uuid`.

  The policies are written in T1, so T3–T6 are built under row-level security from the start.
- **Column types.** Money is `bigint` para. Quantities and unit prices are unconstrained `numeric`. Business days are `date`. Instants are `timestamptz`.
- **Invariants enforced by the database:**
  - Triggers stop changes to a confirmed `receipt` or `receipt_line`, and reject a `receipt_adjustment` made by the person who confirmed the receipt.
  - The app role has no `UPDATE` or `DELETE` on `document`, `document_text`, `approval`, `decision_log`, `check_result`, `audit_log` or `domain_event`.
  - `check_result.sources` must not be empty.
  - `decision_log` stores a snapshot of the policy, the input hash and the code version.
- **No PIB or MB checksum constraints** (PIB is a **verify** item; MB is OQ-23).

**Seed:** the demo tenant "Plava Šolja", with its documents, manual extractions taken from `test/ideal.ts`, and its `ap_case` rows.

**Acceptance:** SQL sums match `data/README.md`: net revenue 533.120,00, card 313.710,00, cash 219.410,00.

**Blocked:** nothing, once D2, D7 and D8 are decided.

### E03-T2: Row-level security and tenant-isolation suite (M)

**Tests:**
- **Meta test.** Every table with `org_id` has a policy and `FORCE` row-level security; the app role has no `BYPASSRLS` and owns no table.
- **Registry test.** Run every repository in the registry under tenant A with tenant B's ids: reads return nothing, writes fail.
- **Pooled connections.** A query without `app.org_id` on a reused pooled connection returns 0 rows.

**Merge it last**, so the registry covers every repository. The login lookup (finding a user's orgs before `org_id` is known) belongs to E04 and ADR 006, so `app_user` and its membership tables are an explicit exception in the meta test.

### E03-T3: Object storage (S)

**Code:**
- `storeDocument` hashes the bytes with sha256 and stores them under `org/<orgId>/doc/<sha256>` with `If-None-Match: *`, so a repeat upload is a no-op.
- `openDocument` returns a stream after the row-level-security lookup.
- Type, size and magic-byte limits.
- On ingest, `pdfText` fills `document_text`.

**Blocked:**
- Retention period (**OQ-32**): object lock is enabled, but with no period set.
- Malware scanning (**OQ-42**): nothing built yet.
- KMS, region and data residency (ADR 001, **OQ-34**): left for E05.

### E03-T4: pg-boss framework and case state machine (M)

**Code:**
- `packages/domain/src/caseState.ts`: a pure transition function, tested row by row. It can start before T1.
- In `apps/worker`:
  - `defineJob` (name, parse, idempotency key, retry with backoff, dead-letter queue, and `send(trx, payload)`);
  - `run.ts`: every handler runs in `withTenant(payload.orgId)` and first inserts its key into `processed_job`, skipping the job if the key exists.
- Job payloads carry only ids and `orgId`, never money (`bigint` can't go into JSON).
- **Agent jobs** have three steps: reserve `agent_call` in one transaction, call the provider outside any transaction, then record the result and enqueue the next job in a second transaction.

**Tests:** after a `SIGKILL` and restart, there is exactly one processed row and one follow-up job; a duplicate enqueue produces one `agent_call`.

**Blocked:** D1 and D10.

### E03-T5: Repositories that build domain inputs (M)

**Code:**
- `loadDataset(trx, companyId, locationId?, from, to)`
- `loadMatchInputs(trx, caseId)`
- `loadPlanningParams(trx, companyId)`

Every row has a `{kind:'row'}` source.

**Acceptance:** with database inputs, the seeded tenant gives the same figures as the file-based tests (Tonic 28 vs 24; Karamel latte 39/27/22/7; PNL 30.079,68 → −16.998,72) and the same `matchInvoice` checks for all 7 cases.

**Blocked:** nothing beyond step 0.

### E03-T6: Audit log and domain events (S)

**Code:**
- `audit(trx, …)`, which stores a jsonb diff through `codec.ts`, and `recordEvent(trx, …)`.
- `audit_log` has the primary key `(id, at)` so it can be partitioned later. It is not partitioned now.

**Tests:** the app role can't update or delete audit rows, and an audit row rolls back with its change.

**Not testable yet:** "every human action endpoint writes an audit row" needs `apps/api` endpoints (E04 and E11). The registry of action endpoints starts empty.

## Branches

1. `roadmap/E03-T1-schema`, from `roadmap/E01-integration`, with one agent. It owns all migrations, `tx.ts`, `codec.ts`, the compose file and the seed. Its first commit is the ADR 007 spike.
2. In parallel from T1, one agent each: `E03-T3-storage`, `E03-T4-pipeline`, `E03-T5-repositories` and `E03-T6-audit`. `E03-T2-isolation` builds its harness in parallel.
   - **No new migrations on the parallel branches.** If one is truly needed, use a timestamp-named file and `allowUnorderedMigrations`.
3. Merge order: T1 → T6 → T3 → T5 → T4 → T2.

## Risks

- **`bigint` ↔ `Minor`.**
  - node-postgres returns `int8` as a string, so set a `BigInt` type parser.
  - `JSON.stringify` throws on `bigint`. Always go through `codec.ts`, and never put money into job payloads.
- **`numeric` ↔ `Decimal`.** Parse to the domain's `Decimal`, never `Number`. Avoid `numeric(p,s)`, which rounds silently.
- **`date`.** node-postgres turns it into a local-midnight `Date`, which can shift Belgrade business days. Parse it as a plain string.
- **`SourceRef` in jsonb.** The database can't check `documentId` inside jsonb, so a ref can dangle. Validate on read, and resolve refs only through lookups scoped by row-level security.
- **Row-level security in jobs.**
  - pg-boss's own tables stay outside row-level security.
  - Every handler goes through `run.ts`; a handler that bypasses it silently sees 0 rows.
  - Use only `set_config(…, true)`, never session-level `SET`.
- **Row-level-security loopholes:**
  - table owners bypass it without `FORCE`;
  - foreign key checks ignore it, hence the composite foreign keys;
  - `current_setting` returns `''` after a pooled transaction ends, hence the `nullif`.
- **pg-boss runs jobs at least once, not exactly once.**
  - The `processed_job` guard and compare-and-set updates handle repeats.
  - A crash during a provider call can still cause a second paid call. Note it in E02's budget accounting.
- **Long transactions.** Never hold a transaction open across an LLM or OCR call.
