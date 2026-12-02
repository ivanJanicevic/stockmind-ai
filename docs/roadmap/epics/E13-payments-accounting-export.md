# E13 — Payments & accounting export

**Phase:** 1 (MVP for pilot agencies) · **Depends on:** E01, E08, E10, E11 · **Owner:** Dev B (integrations)

## Goal
Turn ready and approved invoices into payment orders the client can actually pay: a bank e-banking import file or NBS IPS QR codes. At month end, hand the agency a clean export for their accounting software. We never send money and never log into a bank.

## Why now
The prototype writes `out/payment-draft.csv` with Serbian transfer-order field names. It's a review artifact, not something a bank imports. The bookkeeper still retypes every payment, and that's where the time and errors are. Payment export and accounting export are the two outputs an agency will judge us on.

## Exit criteria
- The bookkeeper can create a payment batch from ready/approved cases, export it, and mark it paid.
- For each pilot client's bank, either an import file accepted by the bank's e-banking or an IPS QR list the owner can scan works end to end (confirmed with a real 1 RSD test payment).
- Every account number is validated with mod-97 before it gets into a batch; every model 97 reference has valid control digits.
- Only `ready` and `approved` cases can enter a batch. A test proves held and needs-approval cases can't.
- The month-end export (invoice list + documents + receipts + approval log) loads into the most used accounting package among pilot agencies, or at least into Excel in the agency's agreed format.

## Tasks
| ID | Task | Size | Depends on |
|---|---|---|---|
| E13-T1 | Payment batches | M | E10-T1, E10-T4 |
| E13-T2 | Payment reference rules (model, poziv na broj, šifra plaćanja) | S | E01-T5, E08-T3 |
| E13-T3 | Bank import file adapters | L | E13-T1, E14-T2 |
| E13-T4 | NBS IPS QR codes | M | E13-T2 |
| E13-T5 | Accounting export | M | E11-T5 |
| E13-T6 | Human-readable payment draft (keep the current CSV) | S | E13-T1 |

### E13-T1 — Payment batches
**Goal:** Group payable invoices into a batch with a clear lifecycle.

**Why:** Agencies pay in runs (weekly, or by due date). A batch is the unit they export, check and mark paid.

**Scope:**
- Batch states: `draft → exported → paid` (or `cancelled`). Cases in a batch move to `in_payment_batch`, then `paid`.
- Create a batch: pick a company, filter by due date range. The list shows only `ready` and `approved` cases not already in a batch. The bookkeeper selects which ones.
- One payment order per invoice (no merging per supplier in MVP; simpler to reconcile).
- Payer account per company (a company may have several accounts; choose one per batch).
- Mark paid: by hand, per batch or per order, with a date. Statement import comes later ([E16](E16-commercial-ops-scale.md) T5).
- Cancel a batch: cases go back to `ready`/`approved`.
- Re-check at export time: if a case changed (new version, new failed check) since it was added, it is removed from the batch with a warning.

**Reuse / change:**
- `PaymentOrder` type and the row building in `src/payments.ts`. Move the row building out of `writeOutputs` in `src/index.ts`.
- `decide()` in `src/ap.ts` is the gate: re-run it at export time.
- The payee account comes from the confirmed `supplier_bank_account` (E07-T2), not from the invoice reading. Today `writeOutputs` takes it from the invoice after the `bank_account` check passed; in production, take the confirmed master record.

**Acceptance criteria:**
- Test: a `held` or `needs_approval` case can't be added (API returns 409).
- Test: a case whose decision changes to `held` after being added is dropped at export, and the bookkeeper sees why.
- Test: the batch total equals the sum of its orders, using integer para (E01-T4), no float drift.
- Every batch action (create, export, mark paid, cancel) is in `audit_log` with the user.

**Dependencies:** E10-T1, E10-T4.

**Size:** M

**Risks / open questions:** Partial payments and paying several invoices in one transfer are out of MVP scope. Confirm with pilot agencies that this is acceptable.

### E13-T2 — Payment reference rules
**Goal:** Every order has the right model, reference (poziv na broj) and payment code (šifra plaćanja), so the supplier can match our payment.

**Why:** A wrong reference means the supplier can't match the payment, and that turns into reminder calls.

**Scope:**
- If the supplier's UBL invoice carries a payment model and reference, use them (**verify** which UBL field the Serbian SEF profile uses for model and poziv na broj).
- Validate model 97 references: numeric only, 2 control digits by mod-97 (ISO 7064 MOD 97-10).
- If there is no usable model, leave the model empty and put the invoice number in the reference. That is today's behaviour, and the comment in `src/payments.ts` explains it.
- Payment code 221 (trade in goods) by default. Configurable per supplier, e.g. for services and utilities (**verify** the right codes for utilities and services).
- Payee and payer accounts are validated with mod-97 (E01-T5) and normalised to 18 digits.

**Reuse / change:**
- `PAYMENT_CODE` and `buildPaymentCsv` in `src/payments.ts`: make the code a per-order field.
- Validators from E01-T5 (`validateAccount`, `model97`).
- The `ACCOUNT` regex in `src/ap.ts` becomes the full mod-97 validator.

**Acceptance criteria:**
- Unit tests with known-valid and known-invalid model 97 references and account numbers.
- An order with an invalid payee account can't be exported; the case returns to the bookkeeper with an explanation.

**Dependencies:** E01-T5, E08-T3.

**Size:** S

**Risks / open questions:** Suppliers sometimes print model 97 references with wrong control digits. Decide: block, or warn and pay anyway? Recommendation: warn, and let the bookkeeper confirm.

### E13-T3 — Bank import file adapters
**Goal:** Export a batch as a file the client's bank e-banking accepts for bulk import.

**Why:** This removes retyping, which is the biggest time cost in the payment step.

**Scope:**
- An `PaymentExporter` interface: `export(batch) → { fileName, mime, bytes }`, plus `validate(batch) → problems[]` (field lengths, allowed characters).
- One adapter per bank or e-banking platform. Start with only the 2–3 banks the pilot clients actually use (from E14-T2).
- Collect real sample import files and the official spec from each bank or from the agency before writing an adapter. Don't build from guesses. (**verify** each bank's import format: fixed-width text, XML, CSV, or ISO 20022 pain.001; and whether Halcom-based platforms share one format.)
- Character set handling: Serbian Latin diacritics (č, ć, ž, š, đ) and Cyrillic; some formats may need transliteration or a specific code page (**verify** per bank).
- Store the exported file in object storage (E03-T3), linked to the batch, with a hash.

**Reuse / change:** `src/payments.ts` stays as the review CSV (T6). New `packages/integrations/bank-formats/`.

**Acceptance criteria:**
- For each supported bank: a golden-file test (our output equals a sample the bank accepted).
- Confirmed acceptance: the agency imports a test file into the real e-banking and a 1 RSD payment succeeds (or the bank's test environment accepts it).
- `validate` catches overlong fields and illegal characters before export (unit tests).

**Dependencies:** E13-T1, E14-T2 (real samples).

**Size:** L

**Risks / open questions:**
- Formats are bank-specific and poorly documented. This is the main risk of the epic; IPS QR (T4) is the hedge that works for every bank.
- Some e-banking platforms may not support import for small business accounts (**verify** per bank).

### E13-T4 — NBS IPS QR codes
**Goal:** For each payment order, generate an IPS QR code the owner can scan in any Serbian mobile banking app.

**Why:** It works with every bank and needs no bank integration. It's the universal fallback, and for small cafés it's often how the owner actually pays.

**Scope:**
- Generate the IPS QR payload per the NBS IPS QR code specification (**verify** the field tags, e.g. K, V, C, R, N, I, SF, S, RO; character limits; encoding; amount format).
- A printable PDF and a mobile list: one QR per order, with supplier, amount, reference and due date shown as text next to the code.
- The owner marks each one as paid in the app after paying, or the bookkeeper marks the batch paid.
- Payload validated before rendering (lengths, account checksum, amount > 0).

**Reuse / change:** Validators from E01-T5. New `packages/integrations/ips-qr/`.

**Acceptance criteria:**
- Generated codes scan correctly in at least 3 different Serbian banks' mobile apps (manual test, recorded with screenshots).
- Unit tests compare payloads to examples from the NBS specification.
- Invalid data (bad account, empty payee name) produces no QR and shows an error.

**Dependencies:** E13-T2.

**Size:** M

**Risks / open questions:** Whether "scan to pay" from a printed or on-screen QR works for business accounts in every app (**verify**).

### E13-T5 — Accounting export
**Goal:** At month end, the agency gets everything it needs to book purchases in its accounting software.

**Why:** Agencies won't switch accounting software. We have to feed theirs.

**Scope:**
- Generic export per company and period:
  - purchase invoice list (XLSX and CSV) with supplier PIB, invoice number, dates, net/VAT/gross per VAT rate, case status, approval (who, when), payment status;
  - ZIP of original documents (XML and PDF), receipts (confirmed lines) and the approval log.
- Then one native adapter for the package most used by the pilot agencies (**verify** which packages pilot agencies use and whether they have an import format).
- Only closed periods (E11-T5) can be exported as "final"; open periods export as "draft" with a watermark row.
- Optional GL account (konto) column, filled when E15-T7 exists.

**Reuse / change:** Ideas from `buildSalesCsv` and `buildRecommendationsCsv` in `src/planning.ts` (CSV builders with `;` and decimal comma). New `packages/integrations/accounting-export/`.

**Acceptance criteria:**
- The VAT totals in the export equal the sum of the invoices' UBL VAT totals for the period (test on seeded data).
- A pilot agency imports or reconciles one month's export without retyping (confirmed in E14).
- The export is reproducible: exporting the same closed period twice gives byte-identical files (except the timestamp).

**Dependencies:** E11-T5 (month-end checklist and lock).

**Size:** M

**Risks / open questions:** The VAT ledger may be kept elsewhere (SEF has its own VAT records); confirm with agencies what they need from us vs from SEF (**verify** how agencies currently handle VAT recording for purchase invoices).

### E13-T6 — Human-readable payment draft
**Goal:** Keep a readable CSV/PDF of each batch for the owner and bookkeeper to check before paying.

**Why:** It's the current product's output and pilots like seeing it; it's also the audit artifact.

**Scope:** Generate from the batch with `buildPaymentCsv`. Keep the "NACRT – NIJE POSLATO / DRAFT – NOT SENT" line and the disclaimer. Add the batch id and the exporter used.

**Reuse / change:** `buildPaymentCsv` in `src/payments.ts`, unchanged except for taking a batch instead of a run.

**Acceptance criteria:** The existing `test/payments.test.ts` cases still pass after the move.

**Dependencies:** E13-T1.

**Size:** S

**Risks / open questions:** None.

Related: [../client-flow.md](../client-flow.md) (C.8 payment run, D month end), [../serbia-integrations.md](../serbia-integrations.md), [../open-questions.md](../open-questions.md), [../risks.md](../risks.md).
