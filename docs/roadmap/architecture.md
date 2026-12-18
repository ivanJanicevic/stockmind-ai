# Target architecture

This is the system we are building. Each part has an epic that builds it; links point to the epic files. Choices that are still open are written up as ADRs in [decisions/](decisions/).

## 1. Shape: a modular monolith with two kinds of process

One TypeScript repo (npm workspaces), one Postgres database, one object store. No microservices: a team of 2–4 cannot operate them, and the load is small. Around 50 agencies × 40 companies × ~10 documents a day is about 20,000 documents a day.

```
packages/
  domain/        pure code, no I/O: today's ap, documents, parsing, findings, analytics, planning,
                 payments, pdf, plus new: money, validation (PIB/MB/mod-97), sourceRef
  agents/        AgentRuntime interface, task definitions (prompt + schema + parser + verifier),
                 provider adapters, optional Mozaik adapter, eval harness
  integrations/  sef/, ocr/, bank-formats/, ips-qr/, pos-import/, accounting-export/
  db/            migrations, repositories (build Dataset and case inputs), row-level-security helpers
apps/
  api/           HTTP API (REST + JSON): auth, uploads, signed document URLs
  worker/        pg-boss workers: pipeline steps and schedulers (SEF sync, nightly, weekly)
  web/           React + Vite single-page app, Serbian first; installable PWA for owners and café staff
```

| Concern | Choice | Decision record |
| --- | --- | --- |
| Hosting | One cloud, EU region. Managed Postgres with point-in-time recovery, versioned object storage, a key-management service, transactional e-mail, containers for `api` and `worker` | [001](decisions/001-hosting.md) |
| Job queue | pg-boss on the same Postgres. Jobs are inserted in the same transaction as the state change, so we get a transactional outbox for free. No Redis. | [002](decisions/002-pg-boss.md) |
| Agent runtime | Our own `AgentRuntime` interface with a default provider adapter. Mozaik is an optional adapter. | [003](decisions/003-agent-runtime-and-mozaik.md) |
| Money | Integer para (minor units) for amounts, decimals for quantities and unit prices | [004](decisions/004-money-types.md) |
| OCR | Decided by a bake-off on real delivery-note photos | [005](decisions/005-ocr-vendor.md) |
| Auth | Self-hosted auth library inside the API, mandatory TOTP MFA for agency roles | [006](decisions/006-auth.md) |
| Migrations | One SQL-first migration tool | [007](decisions/007-migrations.md) |

## 2. Data model

Every tenant table carries `org_id`; most also carry `company_id`. Isolation works in two layers:
- **Organization level:** Postgres row-level security. Each request or job transaction runs `SET LOCAL app.org_id`.
- **Company level:** the application checks the assignment and membership tables ([E03](epics/E03-data-platform-pipeline.md), [E04](epics/E04-identity-access-audit.md)).

### Tenancy and access
```
organization (agency; kind = agency | direct)
 └─ company (client: PIB unique per org, MB, VAT payer flag, approval_policy jsonb, sef_connection)
     └─ location (one café or shop: receiving and POS happen here)
user ── org_membership(role: agency_admin | bookkeeper)
     ── company_assignment(bookkeeper ↔ company)        a bookkeeper sees only assigned clients
     ── company_membership(role: client_owner | client_approver | client_viewer)
     ── location_membership(role: receiver)              café staff
invitation
```

### Master data (versioned with `valid_from` / `valid_to`)
- `supplier`: PIB, MB, name, contact e-mails.
- `supplier_bank_account`: account number, who verified it and when, where it came from. A status of `pending_confirmation` holds every invoice that names this account.
- `item`: internal goods and materials (unit, VAT rate, perishable, tracks expiry).
- `supplier_item`: supplier code or name → item, with a unit conversion factor.
- `price_list`, `price_list_line`: the agreed price per supplier item, with validity dates. They replace today's per-invoice register (`nabavne_cene.csv`).
- `product` and `recipe_line` (a normativ): POS articles and their recipes (Phase 2).
- `planning_params`: lead time, minimum order quantity, safety days. Each value carries a `provenance` of `user | default | synthetic`.
- `recurring_expense`: rent, utilities, telecom. Expected amount and tolerance, for invoices that have no delivery.

### Documents and provenance
- `document`: one row per received file (invoice, credit note, delivery note, price list, POS export).
  - `channel`: one of `sef | upload | email | photo`.
  - Stored with a sha256 hash. Immutable: a re-upload is a new row.
- `document_text`: the text layer, one of:
  - lines derived from the UBL XML;
  - lines from `pdfText`;
  - OCR lines with page and bounding box.
- `extraction`: the result of reading a document.
  - `method`: `ubl_parser | llm | manual`.
  - `payload`: an `InvoiceDoc` or `NoteDoc`.
  - Also stores the verification problems and the agent call id.
- **`SourceRef`** replaces today's `file:line` strings. Every number in the product carries one, and the UI makes it clickable:
  ```ts
  type SourceRef = { documentId?: string; sha256?: string; locator:
    | { kind: 'ubl'; xpath: string }
    | { kind: 'line'; n: number }
    | { kind: 'ocr'; page: number; line: number; bbox: [number, number, number, number] }
    | { kind: 'row'; table: string; id: string; version: number }
    | { kind: 'user'; userId: string; at: string } }
  ```

### Accounts payable
- `receipt` (prijemnica): **our** record of what arrived at a location.
  - Fields: supplier, optional delivery-note document, delivery-note number, delivery date.
  - Status `draft → confirmed`, with who confirmed it and when.
  - Lines: item, quantity, unit, expiry, lot. Every field carries its source (OCR or a user).
  - **Immutable after confirmation.** Changes only through a `receipt_adjustment`, made by a different authorized user, with a reason, and audited.
- `ap_case`: invoice (current version) + receipt.
  - Match type: `three_way | two_way_recurring | no_match_manual`.
  - State machine (full transition table in [E10](epics/E10-ap-pipeline.md)): `awaiting_receipt`, `awaiting_invoice`, `awaiting_pairing`, `needs_manual_reading`, `matching`, `held`, `needs_approval`, `approved`, `ready`, `accepted_in_sef`, `rejected_in_sef`, `in_payment_batch`, `paid`, `closed`.
  - Also stores the SEF deadline, due date and amount.
- `ap_case_revision`: earlier invoice versions (today's `Revision` / `history`).
- `check_result`: one row per check per match run, with the policy version and sources.
- `decision_log`: every decision, with a hash of its inputs and the policy version.
- `claim` (draft, edited, sent), `approval` (append-only, records the user), `sef_action` (accept or reject, user, reason, request and response).
- `payment_batch`, `payment_order`: account, amount, model, reference (poziv na broj), payment code (šifra plaćanja), value date, bank format, exported file.

### POS and analytics (Phase 2)
- `pos_import` and `pos_receipt_line`: PFR receipt number, receipt and transaction type, time, article, quantity, price, tax label, payment method, source row.
- `analytics_snapshot`: company, location, period and kind. Holds the rows with their sources, the code version, and when it was computed.
- `finding`: accepted or rejected, with the cited row ids. `digest`: the weekly summary per company.

### Platform
- `agent_call`:
  - task, prompt version, model;
  - `input_hash` and `idempotency_key` (unique);
  - status, error kind;
  - tokens, `cost_micros`, latency, where the raw output is stored.
- `ai_budget`: monthly budget per organization.
- `audit_log`: append-only. Records who did what to which entity, with before and after.
- `domain_event`: event history and outbox.
- `sef_connection`: encrypted API key, environment, last sync, health.

## 3. Event-driven pipeline

The batch run (`main()` → all agents → Monitoring participant → `finish()`) becomes many small jobs. Each job:
- runs in one transaction;
- has a key, so a repeated job does nothing;
- reads and writes the database, and enqueues its follow-up jobs in the same transaction.

**Only deterministic orchestrator code enqueues agent work.**

```
ACCOUNTS PAYABLE (continuous, per document)
document.received ─► classify (SEF: by code | upload/photo: classify agent)
  SEF invoice (UBL)     ─► parse_ubl (code) ─► pair_case
  PDF / scanned invoice ─► text (pdfText | OCR) ─► extract_invoice (agent) ─► verifyInvoice (code) ─► pair_case
  delivery-note photo   ─► OCR ─► extract_note (agent) ─► verifyNote (code) ─► receipt draft
                            ─► café staff confirm (human) ─► pair_case
pair_case (code: supplier PIB + delivery-note number; otherwise candidates → bookkeeper confirms)
  ─► match (matchInvoice + new checks; re-runs whenever any input changes)
  ─► decide (versioned policy)
       held           ─► draft_claim (agent, once per case version) ─► bookkeeper sends claim / rejects in SEF
       needs_approval ─► notify approvers ─► approval recorded (human) ─► decide again
       ready/approved ─► bookkeeper accepts in SEF (human) ─► can join a payment batch
payment_batch created (human) ─► bank file or IPS QR ─► marked paid (manual, later from bank statements)
period close (human) ─► accounting export ─► period locked

SCHEDULES
every 15 min    sef.sync per connection: new purchase invoices and status changes
daily 06:00     sef.deadline_scan, due-date reminders
nightly         pos.import ─► analytics.compute (code) ─► planning.compute (code)
weekly, Monday  analysts (agents, on the snapshot) ─► digest (agent) ─► guards ─► owner
```

**How an agent job can end:**

| Outcome | Next step |
| --- | --- |
| Success | The output passes the parser and the verifier, and the pipeline continues. |
| Retryable error | Only this one call is retried, with backoff. Today's "re-run every pending loop" is gone. |
| Terminal error, or budget exhausted | The case goes to `needs_manual_reading`. This fails closed, like today's `decide()` with `c.errors`. Deterministic steps keep running. |

## 4. Agent runtime

```ts
interface AgentTask<I, O> {
  name: 'extract_invoice' | 'extract_note' | 'classify_document' | 'extract_price_list' | 'map_items'
      | 'map_columns' | 'draft_claim' | 'explain_hold' | 'analyst_stock' | 'analyst_sales'
      | 'analyst_margin' | 'planner' | 'digest' | 'suggest_gl_account';
  version: string;                                     // e.g. "extract_note@3"
  route: 'vision_extract' | 'cheap_text' | 'writer';   // routing class, not a model id
  render(input: I): { system: string; user: string; images?: Buffer[] };
  schema: JsonSchema;                                  // strict: all properties required, no nullables
  parse(raw: string): Parsed<O>;                       // today's parsers
  verify?(out: O, input: I): string[];                 // verifyNote, verifyInvoice, unsourcedFigures…
}
interface AgentRuntime {
  run<I, O>(task: AgentTask<I, O>, input: I, ctx: {
    orgId: string; companyId: string; subjectId: string; idempotencyKey: string;
  }): Promise<AgentResult<O>>;
}
type AgentResult<O> =
  | { ok: true; output: O; callId: string; model: string; usage: Usage; costMicros: number }
  | { ok: false; callId: string; error: { kind: 'rate_limited' | 'provider_unavailable' | 'quota'
      | 'invalid_output' | 'verification_failed' | 'budget_exceeded' | 'timeout' | 'content_refused';
      retryable: boolean; detail: string } };
```

- **Errors are returned per call, as values.** This replaces process-level `unhandledRejection` handling. Retry and fallback are decided per call from a routing table (route → ordered list of models).
- **Model routing:**
  - Only models approved in the provider list from [E06](epics/E06-legal-compliance.md) are allowed, preferring EU processing.
  - Whether a model supports strict schemas is configured in the routing table, not discovered at runtime the way today's global `useStructuredOutput` flag is.
- **Budgets and metering:**
  - Every call writes an `agent_call` row with its cost, taken from a price table.
  - Each organization has a monthly hard cap, and each case version has a call cap (for example 6).
  - Rate limits are a token bucket in Postgres, shared by all workers.
- **Prompt versioning:**
  - Prompts live in code, one file per task.
  - A CI test fails if a prompt changes without a version bump.
  - Every call stores the prompt version and the model.
- **Evals:**
  - Golden sets per task: the synthetic data now, anonymised pilot documents later.
  - CI replays recorded outputs.
  - A live eval runs on demand and reports field accuracy, verification pass rate and cost per document.
  - A new prompt runs in **shadow mode** on live traffic, logged but not used, before it is switched on.
- **The runtime never moves a case.** It returns data. Orchestrator code applies the checks and `decide()`.

Details: [E02](epics/E02-agent-runtime.md).

### Where agents add value, and where code must decide

| Agents propose (a human or a verifier checks) | Code decides |
| --- | --- |
| Reading delivery-note photos and scans | Parsing UBL XML from SEF |
| Reading invoices that arrive outside SEF (PDF, e-mail) | All arithmetic: totals, VAT, amounts at stake, analytics, planning |
| Extracting supplier price lists | Checksums: PIB, MB, account mod-97, model 97 |
| Mapping supplier items to our items; mapping POS export columns | Pairing by reference, all match checks, `decide()` |
| Pairing candidates when a reference is missing | SEF deadlines, state transitions, permissions |
| Supplier claim letters (Serbian) | Payment files, IPS QR, accounting exports |
| Plain-language hold explanations for owners | Duplicate detection, bank-account change detection |
| Weekly findings and digest; GL account suggestions | |

## 5. What we reuse from the prototype

| File | Status | What changes |
| --- | --- | --- |
| `src/ap.ts` (`matchInvoice`, `decide`, `blockingFailures`, `findSupplier`) | Reuse | Inputs become `{invoice, receipt, priceLines, supplier, policy}`. Typed `SourceRef`. `loadMaster`, `loadCases` (pairing by file name) and `missingDocuments` (text search) are rewritten on the database. |
| `src/documents.ts` (`parseInvoice`, `parseNote`, `verifyInvoice`, `verifyNote`) | Reuse as is | Runs on OCR and PDF text layers. UBL invoices skip quote verification and get XPath sources. |
| `src/parsing.ts` (`unsourcedFigures`, `extractJson`, `quoteInSource`, …) | Reuse as is | |
| `src/findings.ts` (`parseFindings`, `parseReview`) | Reuse as is | |
| `src/pdf.ts` (`pdfText`) | Reuse as is | Used for every uploaded text PDF. Scans go to OCR. |
| `src/analytics.ts`, `src/planning.ts` | Reuse | `Dataset` is built from the database. Inputs are sorted by the function itself. Money moves to minor units. `FILES`/`ref` provenance becomes `SourceRef`. |
| `src/payments.ts` (`PaymentOrder`, `buildPaymentCsv`) | Reuse the shape | The CSV stays as a review file. Real bank formats and IPS QR are added ([E13](epics/E13-payments-accounting-export.md)). |
| `src/report.ts` | Reuse the section logic as view models | The hard-coded café name goes. |
| `src/agents.ts` | Split into versioned task files | Prompts and schemas are kept; the claim signature and café name become parameters. |
| `src/config.ts` | Mostly dropped | `--approve` and `--correct` become product features. |
| `src/index.ts` | Rewrite | Its logic (`completePair`, `submitCorrection`, `failRechecks`, `approveInvoice`, `handleModelError`) is ported into pipeline jobs, services and the agent runtime. |
| `src/dashboard.ts` | Rewrite | Replaced by the web app. The source-tooltip and case-view ideas carry over. |
| `src/data/load.ts` | Test fixtures only | Repositories replace it. `parseRsd` and the row mappers are kept for CSV imports. |
| `data/schema.sql` | Replace | Replaced by schema v1 ([E03](epics/E03-data-platform-pipeline.md)). |
| `test/*` | Keep | The pinned numbers become the regression suite for the seeded synthetic tenant. `test/ideal.ts` generates the eval answer key. |

## 6. Prototype limits we are fixing

- Money is stored as floats. It moves to integer para ([E01](epics/E01-domain-extraction.md)).
- There are no supplier price lists: the "agreed price" is taken from the purchase register for the same invoice ([E07](epics/E07-master-data-onboarding.md)).
- No duplicate-invoice check. No PIB checksum and no account mod-97 check ([E01](epics/E01-domain-extraction.md), [E10](epics/E10-ap-pipeline.md)).
- The payment CSV is not an import format any bank accepts ([E13](epics/E13-payments-accounting-export.md)).
- One café per process, all run state in memory. A crash loses everything ([E03](epics/E03-data-platform-pipeline.md)).
- Approvals record no user identity ([E04](epics/E04-identity-access-audit.md)).
- The dashboard has no authentication: it listens on localhost and polls the whole state every 500 ms ([E11](epics/E11-bookkeeper-workspace.md)).
- Provider keys are global environment variables. No cost tracking, no per-tenant budgets ([E02](epics/E02-agent-runtime.md)).
