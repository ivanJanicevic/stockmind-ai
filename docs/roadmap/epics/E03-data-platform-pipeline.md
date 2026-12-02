# E03 — Data platform and pipeline

**Phase:** 0 (Foundations) · **Depends on:** E01 · **Owner:** Dev A

## Goal

A multi-tenant Postgres database, document storage, and a durable, idempotent job pipeline. Together they replace the prototype's in-memory `AppState`, the files in `data/` and `out/`, and the one-shot batch run.

## Why now

Everything in the prototype is lost when the process exits:
- Run state is held in memory: `AppState` plus about 25 module-level variables in `src/index.ts`.
- Inputs are fixed files next to the code.
- Outputs are overwritten in `out/`.
- Uploads are deleted at every start.

A product for agencies needs:
- persistent cases that live for weeks (waiting for a receipt, a corrected invoice or an approval);
- strict separation between agencies;
- work that survives restarts and deploys.

## Exit criteria

- Migrations create the full schema v1 from empty; a seed script loads the synthetic café "Plava Šolja" as a demo tenant.
- Row-level security is on for every tenant table, and an automated suite proves that tenant A can't read or write tenant B's data through any repository.
- Documents are stored immutably in object storage, addressed by hash, and served through short-lived signed URLs.
- Pipeline jobs are idempotent: killing a worker mid-job neither loses nor duplicates work.
- Analytics computed from the database for the seeded tenant equal the file-based figures.
- Every state change writes an audit-log entry in the same transaction.

## Tasks

| ID | Task | Size | Depends on |
|---|---|---|---|
| E03-T1 | Postgres schema v1 and migrations | L | E01-T3, E01-T4 |
| E03-T2 | Row-level security and tenant-isolation test suite | M | E03-T1 |
| E03-T3 | Object storage for documents | S | E03-T1 |
| E03-T4 | pg-boss pipeline framework and case state machine | M | E03-T1 |
| E03-T5 | Repositories that build the domain inputs | M | E03-T1, E01-T3 |
| E03-T6 | Audit log and domain events (outbox) | S | E03-T1 |

---

### E03-T1 — Postgres schema v1 and migrations

**Goal:** The production data model for tenancy, master data, documents, AP (accounts payable), payments and platform tables.

**Why:** `data/schema.sql` is an unused draft: no tenancy, no payments, no agreed prices, no AP case, no POS receipt header. We need one schema that all apps share.

**Scope:** All tenant tables carry `org_id`; most also carry `company_id`. Full table list and relationships are in [../architecture.md](../architecture.md). Summary:
- **Tenancy and access:**
  - `organization` (agency; `kind = agency | direct`)
  - `company` (PIB unique per org, MB, VAT-payer flag, `approval_policy` jsonb)
  - `location`
  - `user`
  - membership tables: `org_membership`, `company_assignment`, `company_membership`, `location_membership`
  - `invitation`
- **Master data** (versioned with `valid_from` / `valid_to`):
  - `supplier`
  - `supplier_bank_account` (status: `confirmed | pending_confirmation | rejected`)
  - `item`
  - `supplier_item` (supplier code → item, unit conversion factor)
  - `price_list` and `price_list_line`
  - `product`, `recipe_line`
  - `planning_params` (with a `provenance`: `user | default | synthetic`)
  - `recurring_expense`
- **Documents:**
  - `document` (kind, channel `sef | upload | email | photo`, storage key, sha256, received by and at; immutable)
  - `document_text` (text layer lines, with page and bounding box)
  - `extraction` (method `ubl_parser | llm | manual`, payload jsonb, verification problems, status)
- **AP:**
  - `receipt` and `receipt_line` (our receiving record; immutable after confirmation)
  - `receipt_adjustment`
  - `ap_case`, `ap_case_revision`, `check_result`, `decision_log`
  - `claim`, `approval` (append-only), `sef_action`
  - `payment_batch`, `payment_order`
- **POS and analytics** (tables created now, used in Phase 2): `pos_import`, `pos_receipt_line`, `analytics_snapshot`, `finding`, `digest`.
- **Platform:** `agent_call`, `ai_budget`, `audit_log`, `domain_event`, `sef_connection` (encrypted key).
- Money columns are `bigint` para; quantities and prices are `numeric` (see [../decisions/004-money-types.md](../decisions/004-money-types.md)).
- Choose a migration tool (see [../decisions/007-migrations.md](../decisions/007-migrations.md)).
- `npm run db:seed:demo` loads the synthetic café from `data/` through the same import code real tenants will use.

**Reuse / change:**
- `data/schema.sql`: reference for the Serbian business concepts (document types, `pdv_oznaka`), then delete or archive it.
- `src/data/load.ts` row mappers (`loadSales`, `loadPurchases`, `loadCosts`, `loadProducts`, `loadRecipes`): reused by the seed script.
- `data/README.md`: control totals for the seed check.

**Acceptance criteria:**
- `npm run db:migrate` applies cleanly from empty and is reversible in staging.
- After seeding, the control totals match `data/README.md` (net revenue 533.120,00; card 313.710; cash 219.410).
- Foreign keys and unique constraints exist for: PIB per org, `(supplier_id, invoice number)` on documents, the idempotency key on `agent_call`.

**Dependencies:** E01-T3, E01-T4.

**Size:** L

**Risks / open questions:** Tables will change during the pilot. Keep migrations small and forward-only in production.

---

### E03-T2 — Row-level security and tenant-isolation test suite

**Goal:** Make cross-agency data leaks impossible by construction, not by careful coding.

**Why:** One leak of one client's invoices to another agency ends the business. Application-level `WHERE org_id = ?` is easy to forget in one query.

**Scope:**
- Postgres RLS policies on every tenant table, based on `current_setting('app.org_id')`.
- Every request or job transaction starts with `SET LOCAL app.org_id = …` (a helper in `packages/db`). The application database role has no `BYPASSRLS`.
- Company-level access (a bookkeeper sees only assigned clients) is checked in the application layer by `can()` ([E04-T2](E04-identity-access-audit.md)).
- A separate admin role for migrations and support tooling, with audited access only.
- Test suite:
  - creates two orgs with data;
  - for every repository function, calls it as org A with org B's ids and expects no rows or an error;
  - a meta-test lists all tables with an `org_id` column and fails if any has no policy.

**Reuse / change:** New code in `packages/db`.

**Acceptance criteria:**
- The isolation suite runs in CI and covers 100 % of repositories (the test enumerates them).
- Adding a new tenant table without an RLS policy fails CI.
- A query without `app.org_id` set returns zero rows, not all rows.

**Dependencies:** E03-T1.

**Size:** M

**Risks / open questions:** Connection pooling must not leak `app.org_id` between requests. Use `SET LOCAL` inside a transaction, never session-level `SET`.

---

### E03-T3 — Object storage for documents

**Goal:** Store every original document (SEF XML, PDF, photo, CSV export) immutably and safely.

**Why:** Documents are evidence for holds, claims and audits; they must never change after receipt. Today PDFs live in `data/` and uploads in `out/uploads`, which is deleted at every start.

**Scope:**
- An S3-compatible bucket in an EU region (see [../decisions/001-hosting.md](../decisions/001-hosting.md)), versioning on, object lock for the legal retention period ([E06-T4](E06-legal-compliance.md)).
- Content-addressed keys: `org/<orgId>/doc/<sha256>`; uploading the same bytes twice is a no-op, which also helps duplicate detection.
- Signed download URLs with a short lifetime (for example 5 minutes), only after a `can()` check.
- Upload limits: type allow-list (PDF, XML, JPEG/PNG/HEIC, CSV/XLSX), size limit (start with the prototype's 5 MB for PDFs, more for photos), PDF magic-byte check as in `src/dashboard.ts`.
- Malware scanning on upload. **verify** which managed scanning option fits the chosen cloud.
- Encryption at rest with a KMS key.

**Reuse / change:**
- `src/dashboard.ts`: `MAX_UPLOAD_BYTES` and the `%PDF-` check.
- `src/pdf.ts`: `pdfText` runs on ingest to build `document_text` for text PDFs.

**Acceptance criteria:**
- A document can't be overwritten or deleted by the application role (test).
- A signed URL expires and can't be used by another tenant's session.
- An upload with a wrong type or a too-large size is rejected with a clear message.

**Dependencies:** E03-T1.

**Size:** S

**Risks / open questions:** Phone photos (HEIC) may need conversion before OCR; decide in [E09](E09-receiving-capture.md).

---

### E03-T4 — pg-boss pipeline framework and case state machine

**Goal:** A durable job pipeline on Postgres that replaces the prototype's in-memory queue, the Monitoring participant and the run-once flags.

**Why:** The prototype starts dependent agents from one `model.answer` handler, guarded by in-memory sets (`answered`, `invoiceIn`, `noteIn`, `plannerStarted`, `reviewerStarted`). A restart loses everything, and only one run fits in a process. Production cases live for weeks and must react to events (receipt confirmed, correction uploaded, approval given) at any time.

**Scope:**
- pg-boss on the same Postgres (see [../decisions/002-pg-boss.md](../decisions/002-pg-boss.md)); no Redis.
- A job-definition helper: name, payload schema, idempotency key, retry policy (count, backoff), timeout, dead-letter queue.
- Transactional enqueue: a job is inserted in the same transaction as the state change that causes it (outbox pattern), so there is never a state change without its follow-up job, or a job without its state change.
- `ap_case` state machine with an explicit transition table:
  - states: `awaiting_receipt → awaiting_pairing → matching → held | needs_approval | ready → approved → in_payment_batch → paid → closed`, plus `rejected_in_sef` and `needs_manual_reading`;
  - a pure function `transition(state, event) → state | error`, unit-tested the way `decide()` is today.
- Only orchestrator code enqueues agent jobs. Agent jobs use the idempotency key `task:subject:version:inputHash`, which enforces "each agent runs once" (see [../invariants.md](../invariants.md)).
- Admin view: queue depth, failed jobs, retry and dead-letter replay (behind the support role).
- Schedulers (cron jobs): SEF sync, deadline scan, nightly analytics, weekly digest (each implemented in its own epic).

**Reuse / change:**
- `src/index.ts`: `dispatch`, `completePair`, `maybeStartReviewer`, `startPlanner`, `allDone`, `finishIfDone` (reference for the transition logic; ported in [E10-T1](E10-ap-pipeline.md)).
- `src/ap.ts`: `decide` (the decision step).

**Acceptance criteria:**
- Test: kill the worker in the middle of a job, restart it; the job runs exactly once to completion and no duplicate follow-up jobs exist.
- Test: enqueue the same agent job twice with the same idempotency key; only one provider call happens.
- Every transition in the table has a unit test, and invalid transitions are rejected.

**Dependencies:** E03-T1.

**Size:** M

**Risks / open questions:** pg-boss throughput is fine for our scale (tens of thousands of jobs a day). Revisit only if the queue table becomes a bottleneck.

---

### E03-T5 — Repositories that build the domain inputs

**Goal:** Data-access functions that load the inputs the domain functions need, for one company, location and period, straight from the database.

**Why:** After [E01-T2](E01-domain-extraction.md), `matchInvoice`, the analytics and planning take plain inputs. Something has to build those inputs from Postgres, with `SourceRef`s pointing at database rows.

**Scope:**
- `loadMatchInputs(caseId)` → `{ invoice, receipt, priceLines, supplier, payer, policy }`.
- `loadDataset(companyId, locationId?, from, to)` → the analytics `Dataset` (sales, purchases, costs, products, recipes, materials), with row-level `SourceRef`s (`{ kind: 'row', table, id, version }`).
- `loadPlanningParams(companyId)`.
- All repositories run inside a tenant transaction (E03-T2).
- Sorted output where the domain still benefits from it (but the domain no longer depends on it, see [E01-T6](E01-domain-extraction.md)).

**Reuse / change:**
- `src/data/load.ts`: `Dataset` type and mapping logic.
- `src/analytics.ts`, `src/planning.ts`: unchanged consumers.

**Acceptance criteria:**
- With the seeded demo tenant, `stockCheck`, `weeklyTrend`, `periodResult`, `productProfit`, `lotRisk` and `replenishment` return the same figures as the file-based tests (Tonic oversold 28 vs 24; Karamel latte 39/27/22/7; PNL 30.079,68 → −16.998,72).
- Every returned row has at least one database `SourceRef`.

**Dependencies:** E03-T1, E01-T3.

**Size:** M

**Risks / open questions:** Months of POS lines per location can be large. Aggregate in SQL (daily sums per product) once volume grows, rather than loading every receipt line.

---

### E03-T6 — Audit log and domain events (outbox)

**Goal:** An append-only record of who did what, and a history of domain events.

**Why:** Agencies, owners and (in a dispute) suppliers or auditors must be able to see who accepted an invoice in SEF, who approved a payment and who adjusted a receipt. The prototype records an approver as the string "dashboard at <time>".

**Scope:**
- `audit_log`: actor (user id or `system` / job id), action, entity type and id, before and after (jsonb diff), IP and user agent for human actions, timestamp.
- Written in the same transaction as the change, through a helper used by every service.
- The application role has `INSERT` only on `audit_log` (no `UPDATE` / `DELETE`).
- `domain_event`: events such as `document.received`, `receipt.confirmed`, `case.decided`, `approval.recorded`; they serve as the outbox for jobs and as history for the UI timeline.
- UI: the case timeline in [E11-T3](E11-bookkeeper-workspace.md) reads from these tables.

**Reuse / change:** Replaces `approvalNotes` and the timeline map in `src/index.ts`.

**Acceptance criteria:**
- Every human action endpoint writes an audit row (a test iterates over the action endpoints).
- `UPDATE audit_log` as the application role fails.

**Dependencies:** E03-T1.

**Size:** S

**Risks / open questions:** The audit log will grow without bound. Partition it by month and apply the retention period from [E06-T4](E06-legal-compliance.md).
