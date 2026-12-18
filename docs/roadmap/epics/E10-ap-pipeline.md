# E10 — AP pipeline: pairing, matching, decision, holds, claims

**Phase:** 1 (MVP for pilot agencies) · **Depends on:** E01, E02, E03, E07 (E08, E09 feed it) · **Owner:** dev A

## Goal
Replace the prototype's one-shot batch run with a persistent, event-driven accounts-payable pipeline: each invoice and each receipt moves a case through a tested state machine; deterministic code pairs, matches and decides; agents only read documents and draft text; people make every external decision.

## Why now
This is the core of what agencies pay for and the heart of the prototype (`src/ap.ts`). The matching logic is reusable almost as is, but the orchestration in `src/index.ts` (module globals, one Mozaik runtime, `completePair`, `handleInvoice`, `handleNote`, `afterCase`, `failRechecks`, in-memory flags) cannot serve many companies or survive a restart. See [architecture.md](../architecture.md) and [invariants.md](../invariants.md).

## Exit criteria
- The synthetic café's 7 cases, seeded into the database, reproduce the README decision table end to end (held ×5, needs approval ×1, ready ×1, plus the three register invoices with no document).
- Pairing works by supplier PIB + delivery-note number, with candidates and human confirmation when the reference is missing.
- Any change to an input (receipt confirmed, price list edited, correction, adjustment, bank account confirmed) re-runs the match for affected cases.
- New checks (duplicate invoice, bank account changed, price-list tolerance, two-way recurring, missing receipt/invoice) are live and tested.
- Claims and hold explanations are drafted once per case version, guarded by `unsourcedFigures`, and never sent automatically.
- Killing a worker at any point loses or duplicates nothing.

## Tasks
| ID | Task | Size | Depends on |
|---|---|---|---|
| E10-T1 | Case orchestration on pg-boss (state machine) | L | E03-T4, E01-T2 |
| E10-T2 | Pairing by reference | M | T1 |
| E10-T3 | New checks | M | E07-T2, E07-T3 |
| E10-T4 | Decision policy | S | T1 |
| E10-T5 | Claims and hold explanations | M | E02-T1, T1 |
| E10-T6 | Manual reading fallback | S | T1 |

## The `ap_case` state machine

| State | Meaning |
|---|---|
| `awaiting_receipt` | Invoice in, no confirmed receipt yet (three-way case) |
| `awaiting_invoice` | Receipt confirmed, no invoice yet |
| `awaiting_pairing` | Documents in but pairing needs a human (no or ambiguous reference) |
| `needs_manual_reading` | An agent reading failed or budget exhausted; a person must enter fields |
| `matching` | Match job queued or running |
| `held` | At least one blocking check failed, or an error occurred |
| `needs_approval` | All checks pass, amount above limit (or policy requires approval) |
| `approved` | A person approved it |
| `ready` | All checks pass, no approval needed |
| `accepted_in_sef` | Bookkeeper accepted in SEF (SEF invoices only) |
| `rejected_in_sef` | Bookkeeper rejected in SEF; waiting for a correction or closed |
| `in_payment_batch` | Included in a payment batch (E13) |
| `paid` | Marked paid |
| `closed` | Cancelled, credited in full, or closed manually with a reason |

| From | Event | To | Who |
|---|---|---|---|
| (new) | invoice parsed/extracted, receipt exists and paired | `matching` | code |
| (new) | invoice in, no receipt, three-way supplier | `awaiting_receipt` | code |
| (new) | invoice in, supplier marked two-way / recurring | `matching` | code |
| (new) | receipt confirmed, no invoice | `awaiting_invoice` | code |
| `awaiting_receipt` / `awaiting_invoice` | other document arrives and pairs | `matching` | code |
| any waiting state | pairing ambiguous | `awaiting_pairing` | code |
| `awaiting_pairing` | bookkeeper confirms pair | `matching` | human |
| any reading step | agent terminal error / budget exceeded | `needs_manual_reading` | code |
| `needs_manual_reading` | bookkeeper enters fields | `matching` | human |
| `needs_manual_reading` | bookkeeper enters invoice fields, no confirmed receipt yet | `awaiting_receipt` | human |
| `matching` | `decide()` = held | `held` | code |
| `matching` | `decide()` = needs_approval | `needs_approval` | code |
| `matching` | `decide()` = ready | `ready` | code |
| `needs_approval` | approver approves | `approved` | human |
| `needs_approval` | approver rejects | `held` (reason recorded in `decision_log`) | human |
| `held` / `needs_approval` / `ready` / `approved` | input changed (receipt adjusted, price list edited, account confirmed, correction) | `matching` | code |
| `accepted_in_sef` | input changed | stays `accepted_in_sef`; only a warning event is recorded | code |
| `held` | bookkeeper rejects in SEF | `rejected_in_sef` | human |
| `held` / `rejected_in_sef` | corrected invoice / credit note linked | `matching` (version + 1) | code |
| `ready` / `approved` | bookkeeper accepts in SEF | `accepted_in_sef` | human |
| `ready` / `approved` / `accepted_in_sef` | added to payment batch | `in_payment_batch` | human |
| `in_payment_batch` | batch marked paid | `paid` | human |
| `in_payment_batch` | removed from its batch, dropped at export, or batch cancelled (E13-T1) | the state it was added from: `ready` / `approved` / `accepted_in_sef` | human |
| any open state | SEF storno / full credit / manual close | `closed` | code / human |

Rules: only `decide()` moves a case into `held`, `needs_approval` or `ready`, with one exception: an approver's explicit rejection moves a `needs_approval` case to `held` (recorded in `decision_log` with the approver as `decided_by`). Nothing moves a held case toward payment except a new match run on changed inputs. An approval can never act on a `held` case. An `accepted_in_sef` case is never re-matched; a changed input only records a warning event. The transition table is one module with a unit test per row, the way `decide()` is tested today in `test/ap.test.ts`.

Decided 2026-12-18 (prototype-like): a rejected approval holds the case; a corrected invoice can be linked from `held` as well as `rejected_in_sef`; an `accepted_in_sef` case only gets a warning on changed inputs.

## Checks

Existing checks from `src/ap.ts` `matchInvoice` (kept, inputs adapted in E01-T2):

| # | Check | Blocking | Production change |
|---|---|---|---|
| 1 | `invoice_sources` — invoice reading verified against the document | yes | For SEF XML: "parsed from XML, totals reconcile" |
| 2 | `note_sources` — delivery-note reading verified | yes | Becomes `receipt_confirmed`: receipt exists and is confirmed |
| 3 | `known_supplier` — invoice PIB is a known supplier | yes | Supplier repository instead of `dobavljaci.json` |
| 4 | `bank_account` — valid format and equals the supplier's account | yes | Must equal a **confirmed** account; plus mod-97 |
| 5 | `same_supplier` — note PIB = invoice PIB | yes | Receipt supplier = invoice supplier |
| 6 | `note_reference` — invoice cites this delivery-note number | yes | Kept; pairing rules in T2 |
| 7 | `in_purchase_register` — invoice is in the purchase register | yes | Replaced by `has_price_basis` (price-list lines exist for the supplier) |
| 8 | `delivery_date` — note date = register date | yes | Receipt date vs invoice delivery date, tolerance in days (policy) |
| 9 | `due_date` — due ≥ issue date | yes | Kept |
| 10 | `not_delivered <code>` — invoiced line missing from note | yes | Against receipt lines |
| 11 | `quantity <code>` — invoiced ≠ delivered | yes | Against receipt; amount at stake kept |
| 12 | `no_agreed_price <code>` — no agreed price | yes | Price-list line valid on delivery date |
| 13 | `price <code>` — invoiced ≠ agreed | yes | Policy tolerance; amount at stake kept |
| 14 | `vat_rate <code>` — VAT rate ≠ agreed | yes | Against price-list / item VAT rate |
| 15 | `line_total <code>` — qty × price × (1 + VAT) ≠ line total | yes | Money types (E01-T4), configurable rounding tolerance |
| 16 | `expired <code>` — expired before delivery | yes | Expiry from receipt line |
| 17 | `short_expiry <code>` — expires within 7 days | no (warning) | Days configurable per item group |
| 18 | `not_invoiced <code>` — on note, not on invoice | no (warning) | Kept |
| 19 | `invoice_total` — sum of lines = amount to pay | yes | Kept |

New checks (T3):

| Check | Blocking | Rule |
|---|---|---|
| `duplicate_invoice` | yes for same supplier + same normalised number; warning for same supplier + same amount within 30 days | Normalise with `compact` |
| `bank_account_changed` | yes | Account seen for the first time, or status `pending_confirmation` (E07-T2) |
| `price_tolerance` | as `price` | Difference within policy tolerance → pass with info note |
| `recurring_amount` | yes | Two-way case: amount within tolerance of `recurring_expense` |
| `missing_receipt` / `missing_invoice` | report only | Rebuilt `missingDocuments` on the database (period checklist, E11-T5) |
| `already_paid` | yes | Same supplier + reference already in a paid batch |

### E10-T1 — Case orchestration on pg-boss (state machine)
**Goal:** port the prototype's orchestration into idempotent jobs driving the `ap_case` state machine.

**Why:** the prototype coordinates everything in memory inside one process; production needs persistence, many companies at once and safe retries.

**Scope:**
- Jobs: `case.pair`, `case.match`, `case.decide`, `case.draft_claim`, triggered by domain events (`document.received`, `extraction.verified`, `receipt.confirmed`, `price_list.changed`, `supplier_account.confirmed`, `correction.linked`, `approval.recorded`).
- Each job reads the database, writes results and enqueues the next job in the same transaction (outbox).
- Idempotency key per job: `task:case_id:version:input_hash`. A duplicate event does nothing.
- Every match run stores `check_result` rows with `policy_version`, and a `decision_log` row.
- Agent jobs are enqueued only by this orchestrator (run-once rule from [invariants.md](../invariants.md)); per-case cap of agent calls per version (for example 6).
- Dead-letter queue and an admin replay action (E16-T3).

**Reuse / change:** port logic from `src/index.ts` `completePair`, `handleInvoice`, `handleNote`, `afterCase`, `failRechecks`, `maybeStartReviewer` guards; call `src/ap.ts` `matchInvoice`, `decide`, `blockingFailures` (refactored in E01-T2). Delete the global `answered`, `invoiceIn`, `noteIn` flags; their role is taken by case state and idempotency keys.

**Acceptance criteria:**
- Synthetic scenario end to end in the database reproduces the README table (integration test).
- Chaos test: killing the worker after each step and restarting yields the same final state with no duplicate agent calls.
- A change to a price list re-runs only the open cases of that supplier.

**Dependencies:** E03-T4, E01-T2, E02-T1.

**Size:** L

**Risks / open questions:** none open on the transition table. Re-matching `accepted_in_sef` cases after a price-list edit only warns, never reopens (decided 2026-12-18, in the table above).

### E10-T2 — Pairing by reference
**Goal:** pair invoices with receipts by supplier PIB + delivery-note number, with human confirmation when unclear.

**Why:** the prototype pairs `faktura-NN` with `otpremnica-NN` by file name (`loadCases`), which only works in the demo.

**Scope:**
- Exact rule: same company, same supplier PIB, invoice's delivery-note reference = receipt's note number after `compact` normalisation.
- MVP cardinality: one invoice ↔ one or more receipts (partial deliveries invoiced together). Many invoices ↔ one receipt goes to manual.
- No reference: candidates ranked by same supplier, delivery date within 7 days, item overlap, amount similarity; bookkeeper confirms in the case view.
- Unpairing is a human action with a reason; it re-runs the match.

**Reuse / change:** replaces `src/ap.ts` `loadCases`; uses `src/parsing.ts` `compact`.

**Acceptance criteria:**
- Exact-reference pairs are made with no human action (test).
- Ambiguous cases (two receipts with the same number) go to `awaiting_pairing`, never paired silently.
- Pairing decisions by people are audited.

**Dependencies:** E10-T1.

**Size:** M

**Risks / open questions:** suppliers that never print a note number; per-supplier rule "pair by date + items" can come after the pilot.

### E10-T3 — New checks
**Goal:** add the checks real AP needs that the demo did not have (see table above).

**Why:** duplicate payments and bank-account fraud cost more than price differences; recurring bills (rent, utilities) have no delivery and need a two-way check.

**Scope:**
- Implement each new check as a pure function with input types from E01-T2 and its own tests.
- `match_type` on the case: `three_way` (default for goods), `two_way_recurring` (supplier flagged in E07-T5), `no_match_manual` (bookkeeper decided, reason required).
- Rebuild `missingDocuments` on the database: receipts with no invoice and invoices with no receipt after N days, per period.

**Reuse / change:** `src/ap.ts` `add()` pattern and `Check` type (with `SourceRef`, E01-T3); `missingDocuments` (replace `invoiceText.includes(no)` with key lookups).

**Acceptance criteria:**
- Each new check has positive and negative tests.
- An invoice with the same supplier and number as an earlier one is held even if the amount differs.
- Blocking new checks can't be downgraded by policy.

**Dependencies:** E07-T2, E07-T3, E10-T1.

**Size:** M

**Risks / open questions:** legitimate re-issued invoices with the same number after storno; storno detection from SEF status (E08-T4) clears the duplicate.

### E10-T4 — Decision policy
**Goal:** `decide()` takes a versioned per-company policy.

**Why:** agencies have different limits and approval habits per client; today it's one global `APPROVAL_LIMIT_RSD`.

**Scope:**
- Policy fields: approval limit, approvers, whether approval is needed below the limit, tolerances, warning-to-blocking upgrades (for example make `short_expiry` blocking for one client).
- Blocking checks can never be downgraded. Policy can only add strictness.
- Policy changes are versioned; each decision stores the version used.

**Reuse / change:** `src/ap.ts` `decide(c, limitRsd, approved)` → `decide(checks, amount, policy, approvals)`; keep the rule that approval never releases `held`.

**Acceptance criteria:**
- Existing `decide` tests in `test/ap.test.ts` pass with an equivalent default policy.
- A test proves approval of a held case is impossible for every policy combination (property test).

**Dependencies:** E10-T1.

**Size:** S

**Risks / open questions:** none significant.

As built (`packages/domain/src/ap.ts` `Policy`, `policy.ts`): `approvalLimitRsd`, `approvalBelowLimit`, `approvers` (user ids, empty = any approver), `shortExpiryDays`, `priceTolerance` as `{ para }` or `{ pct }` (a price-list line's own tolerance wins), `amountTolerancePara`, `vatRounding` (per line or per document stays a policy value, default per line half-up, pending OQ-24) and `blockingWarnings` (`short_expiry`, `not_invoiced`). A policy change bumps `company.policy_version`, is audited, and re-matches and re-decides the company's open cases (`policyChanged`); an `accepted_in_sef` case only gets a warning. `decision_log` also stores the amount, so `replayDecisions` can re-run `decide()` from the log.

### E10-T5 — Claims and hold explanations
**Goal:** draft a Serbian supplier claim for held cases and a plain-language explanation for owners.

**Why:** the claim is the most visible "AI saved me time" moment for bookkeepers; owners need to understand a hold in one sentence.

**Scope:**
- `draft_claim` task (existing Claims Writer prompt): once per case version, only when our own reading is verified (no claim if our clerks' reading failed, as today). Signature uses the company name, not "Kafe Plava Šolja".
- `explain_hold` task: 1–3 sentences for the owner, citing the failed checks.
- Both pass `unsourcedFigures` against the cited checks and documents; failing text is rejected and the case shows the plain check list instead.
- Bookkeeper edits and sends: MVP via `mailto:` / copy to clipboard, recorded as `claim.sent_at` by the user; in-app sending with tracking later.

**Reuse / change:** `src/agents.ts` `CLAIMS_WRITER`, `CLAIM_SCHEMA`, `claimMessage`; `src/parsing.ts` `parseVerification`, `unsourcedFigures`; guard logic from `src/index.ts` `handleClaim`.

**Acceptance criteria:**
- No claim is ever sent without a user action (architecture test).
- A drafted claim containing a figure not in the evidence is rejected (test with a fake agent).
- The five demo holds produce claims whose figures all pass the guard.

**Dependencies:** E02-T1, E10-T1.

**Size:** M

**Risks / open questions:** tone and legal wording of claims — have one pilot bookkeeper review the template.

### E10-T6 — Manual reading fallback
**Goal:** when an agent can't read a document, the bookkeeper enters the fields next to the document view.

**Why:** fail closed without blocking work; also the path when the AI budget is exhausted.

**Scope:**
- Form for invoice or note fields beside the document (PDF/photo with zoom).
- Every entered value gets a `user` source.
- Entered readings go through the same checks; they are marked "entered by hand" on the case.

**Reuse / change:** `InvoiceDoc` / `NoteDoc` types from `src/documents.ts`.

**Acceptance criteria:**
- A case in `needs_manual_reading` can reach `ready` only through this form.
- Manual readings are audited and visible in case history.

**Dependencies:** E10-T1.

**Size:** S

**Risks / open questions:** none.
