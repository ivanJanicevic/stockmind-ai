# E08 — SEF integration (purchase invoices)

**Phase:** 1 (MVP for pilot agencies) · **Depends on:** E01, E03, E04, E05-T3 · **Owner:** dev B

## Goal
Every purchase invoice a client company receives in SEF (Sistem elektronskih faktura) appears in StockMind automatically, as structured data with exact provenance, and the bookkeeper can accept or reject it in SEF from our inbox, always as a human action.

## Why now
In Serbia most B2B invoices already go through SEF as UBL XML. Parsing that XML with code removes the most expensive and riskiest agent in the prototype (the Invoice Clerk reading PDFs) for most documents. SEF also imposes accept/reject deadlines, which is the bookkeeper's real daily pressure and the best reason to open our inbox each morning. See [serbia-integrations.md](../serbia-integrations.md).

## Exit criteria
- A company's SEF API key is stored encrypted, tested and monitored.
- New and changed purchase invoices sync within 15 minutes; a 6-month backfill works.
- UBL is parsed into `InvoiceDoc` with an XPath source for every value, and the AP pipeline runs on it without any LLM call.
- SEF status and the accept/reject deadline are visible on every case and escalated before they expire.
- Accept and reject happen only from a user click, with the user recorded in the audit log.
- Credit notes and corrected invoices link to the original case and trigger a re-match against the same receipt.

## Tasks
| ID | Task | Size | Depends on |
|---|---|---|---|
| E08-T1 | SEF client and connection management | M | E05-T3 |
| E08-T2 | Purchase-invoice sync and backfill | M | T1, E03-T4 |
| E08-T3 | UBL parser → `InvoiceDoc` | M | E01-T3 |
| E08-T4 | SEF status sync and deadline scan | S | T2 |
| E08-T5 | Accept and reject actions (human only) | M | T1, E04-T2 |
| E08-T6 | Credit notes and corrections | M | T3, E10-T1 |

**Rule for this epic:** use only endpoints, fields and rules confirmed in the official SEF API documentation / Swagger. This file intentionally contains no endpoint paths. Every SEF behaviour below marked **verify** goes to [open-questions.md](../open-questions.md) and must be answered from the official docs or the SEF demo environment before coding.

### E08-T1 — SEF client and connection management
**Goal:** a typed SEF client and a per-company connection with an encrypted API key.

**Why:** everything in this epic goes through it; key handling is a security and trust issue for agencies.

**Scope:**
- `sef_connection` per company: environment (demo / production), encrypted API key (KMS envelope, E05-T3), status, last successful call, last error.
- Connect flow: the client's authorised person (or the bookkeeper, if SEF allows delegated access — **verify**: how SEF delegation to an accounting agency works and whether one key can serve many companies) generates an API key in the SEF web app and pastes it; we call a harmless read endpoint to test it.
- Typed client generated from or checked against the official OpenAPI/Swagger (**verify**: availability of an official spec).
- Rate limiting and retry with backoff inside the client (**verify**: SEF rate limits).
- Key rotation: paste a new key, test, swap; the old key is wiped.
- Health job: daily test call; failing connections show on the agency dashboard and notify the bookkeeper.

**Reuse / change:** new code in `packages/integrations/sef/`. Error classification pattern from `src/index.ts` `describeError`.

**Acceptance criteria:**
- The key is never logged, never returned by the API after saving, and is stored only encrypted (test greps logs).
- A connection test against the SEF demo environment passes in CI (contract test, nightly).
- A revoked key turns the connection to `failing` within one sync cycle and stops sync without crashing other companies.

**Dependencies:** E05-T3.

**Size:** M

**Risks / open questions:** if agencies must ask every client to generate a key, onboarding friction is high; the delegation answer can change the onboarding flow in [client-flow.md](../client-flow.md).

### E08-T2 — Purchase-invoice sync and backfill
**Goal:** pull new and changed purchase invoices into immutable `document` rows and start the pipeline.

**Why:** this replaces the prototype's `data/text/faktura-*.txt` files as the main invoice source.

**Scope:**
- Scheduled job per connection every 15 minutes (pg-boss, [002-pg-boss](../decisions/002-pg-boss.md)); use push notifications instead if SEF offers them (**verify**: webhook/notification support).
- Cursor per connection (last change time or id, depending on what the API offers — **verify**: how to list purchase invoices changed since a point in time).
- For each invoice: download the UBL XML (and the PDF visualisation if offered — **verify**), store in object storage by sha256, insert `document` (channel `sef`, `sef_invoice_id`), emit `document.received`.
- Backfill: same job with a start date (default 6 months) for onboarding (E07-T5); throttled so one company's backfill does not starve others.
- Sync lag metric per connection (E05-T2).

**Reuse / change:** none from the prototype; feeds E10-T1.

**Acceptance criteria:**
- Running sync twice creates no duplicate documents (unique on company + `sef_invoice_id` + sha256).
- Killing the worker mid-sync loses nothing; the next run resumes from the cursor.
- A 6-month backfill for a company with 1.000 invoices finishes without hitting SEF limits.

**Dependencies:** E08-T1, E03-T3, E03-T4.

**Size:** M

**Risks / open questions:** does SEF return invoices received before the API key was created (**verify**)? If not, backfill needs another path.

### E08-T3 — UBL parser → `InvoiceDoc`
**Goal:** deterministic mapping from Serbian UBL 2.1 invoices to our `InvoiceDoc`, with an XPath `SourceRef` for every value.

**Why:** with structured input, the "every number has a source" rule is satisfied by the XML itself; no quote verification or LLM is needed.

**Scope:**
- Map: invoice number, issue date, due date, seller PIB/name, seller bank account, delivery-note reference, lines (supplier code, name, quantity, unit, unit price, VAT rate, line total), VAT breakdown, payable amount, payment model and reference (**verify**: exact UBL elements used in the Serbian profile for delivery-note reference, account, model/reference, VAT category codes).
- Document types: commercial invoice, credit note, debit note, advance invoice (**verify**: Serbian type codes); unsupported types go to a manual queue, never silently dropped.
- Units: map UN/ECE unit codes to our units.
- Amounts parsed straight into `Minor` / decimal types (E01-T4), never floats.
- `extraction` row with method `ubl_parser`; `invoice_sources` check becomes "parsed from SEF XML" (pass when parsing succeeded and totals reconcile).

**Reuse / change:** `src/documents.ts` `InvoiceDoc` / `InvoiceLine` types (extended with `SourceRef`); `src/ap.ts` `invoice_total` and `line_total` checks still run on the parsed values.

**Acceptance criteria:**
- Golden tests on at least 30 real anonymised SEF XMLs from pilot agencies (E14-T2) and the official samples.
- Every field in the resulting `InvoiceDoc` has an XPath ref that resolves in the stored XML (test).
- A malformed or unexpected XML produces a clear `manual` state, never a partially filled invoice that can be paid.

**Dependencies:** E01-T3, E01-T4, E14-T2 (real samples).

**Size:** M

**Risks / open questions:** suppliers put the delivery-note number in different places or only in free text; collect samples early and support a per-supplier override rule.

### E08-T4 — SEF status sync and deadline scan
**Goal:** mirror SEF invoice status on the case and never miss an accept/reject deadline.

**Why:** missing the deadline has legal and VAT consequences for the client (**verify**: the current deadline rule and what happens when the buyer takes no action); this is the bookkeeper's main daily risk.

**Scope:**
- Store SEF status on `ap_case` (new, seen, approved/accepted, rejected, cancelled, storno — **verify**: exact SEF status list).
- Compute `sef_deadline_at` from the confirmed rule (**verify**).
- Daily 06:00 job: cases with deadline within 3 days → inbox priority + notification; within 1 day → escalate to agency admin.
- Detect status changes made directly in SEF (outside StockMind) and record them as external actions.
- Cancelled/storno invoices close the case.

**Reuse / change:** none; feeds the inbox sort in E11-T2.

**Acceptance criteria:**
- Pilot metric: zero missed SEF deadlines (E14-T3).
- An invoice accepted directly in SEF shows as accepted in StockMind within one sync cycle, marked "done outside StockMind".

**Dependencies:** E08-T2.

**Size:** S

**Risks / open questions:** whether status changes are visible through the same listing as new invoices (**verify**).

### E08-T5 — Accept and reject actions (human only)
**Goal:** the bookkeeper accepts or rejects an invoice in SEF from the case view, with a reason on reject.

**Why:** this is the "agents never decide alone" rule applied to the most consequential external action.

**Scope:**
- Accept: allowed only for cases in `ready` or `approved`. Bulk accept for many ready cases with one confirmation dialog listing them.
- Reject: allowed for `held` cases; reason required, prefilled from failed checks in plain Serbian ("Fakturisano 72 kom, primljeno 48 kom…"), editable (**verify**: max comment length and allowed characters).
- Store a `sef_action` row: user, case, request, response, status; retry on transient errors without double-submitting (idempotency).
- No background job, agent or policy can call accept/reject; the API endpoint requires an interactive user session.

**Reuse / change:** reason text built from `Check.detail` in `src/ap.ts`; same figures guard as claims (`unsourcedFigures` in `src/parsing.ts`) if an agent drafts the text.

**Acceptance criteria:**
- Code search / test: the SEF accept and reject client methods are called only from the user-action handler (architecture test).
- Every action has `user_id` and an `audit_log` row.
- Accepting a `held` case is impossible (API returns 409).

**Dependencies:** E08-T1, E04-T2, E10-T4.

**Size:** M

**Risks / open questions:** some agencies may want owners to accept in SEF themselves; role permission is configurable per company.

### E08-T6 — Credit notes and corrections
**Goal:** a credit note, debit note or corrected invoice is linked to the original case and re-matched against the same receipt.

**Why:** the normal end of a hold is a supplier correction. The prototype already supports this for uploaded PDFs (`submitCorrection`); production needs it for SEF documents too.

**Scope:**
- Link by the original-invoice reference in the UBL (**verify**: billing-reference element used in Serbia), else propose candidates (same supplier, open held case) for the bookkeeper to confirm.
- Corrected invoice: new `document`, `ap_case.version + 1`, previous version moved to `ap_case_revision`, re-match against the unchanged receipt.
- Credit note: applied to the original case amount; the match uses invoice minus credit note lines.
- Max versions per case (prototype `MAX_VERSIONS = 3`) becomes a policy setting with a manual escape.

**Reuse / change:** generalise `submitCorrection`, `Revision`, `history` and `corrects` handling from `src/index.ts` and `src/ap.ts` into a corrections service; the `in_purchase_register` lookup by original invoice number becomes "match against the original case's receipt and price lines".

**Acceptance criteria:**
- The prototype scenario (faktura-07 corrected to 48 Sprite) works end to end from a SEF-style XML: held → corrected → ready.
- The receipt is never modified by a correction (test, see [invariants.md](../invariants.md)).
- History shows every version with its checks.

**Dependencies:** E08-T3, E10-T1.

**Size:** M

**Risks / open questions:** partial credit notes covering several invoices; MVP supports one-to-one links and sends the rest to manual.
