# E01 — Domain extraction and hardening

**Phase:** 0 (Foundations) · **Depends on:** none · **Owner:** Dev A (domain + pipeline)

## Goal

Turn the hackathon's pure business logic into a reusable `packages/domain` library. It should have no file I/O and no café-specific constants, it should use safe money types, and it should carry structured provenance. Every later epic (database, pipeline, SEF, analytics) builds on it.

## Why now

The most valuable code in the prototype is already pure: the three-way match, the document verifiers, the figure guards, analytics and planning. It is also tied to fixed files in `data/`, uses `file:line` strings as sources, and does money math in floats. These need fixing first, while the test suite still pins every number of the synthetic dataset, so any regression shows up immediately. If we build the database or pipeline on top of the current shapes, we will have to migrate twice.

## Exit criteria

- `packages/domain` builds and its tests pass in CI. The existing number-pinning tests (`test/ap.test.ts`, `test/analytics.test.ts`, `test/planning.test.ts`, …) pass with the same figures.
- No module in `packages/domain` imports `node:fs`, `process.env` or anything Mozaik-related.
- Every `Check`, computed analytics row and finding carries typed `SourceRef`s, not plain strings.
- Money amounts are integer minor units (para) and quantities and prices are decimals. VAT rounding rules are documented and tested.
- Serbian validators (PIB, MB, bank account mod-97, model 97 reference) exist with tests.
- The café name, payer and other tenant data are parameters, not constants.

## Tasks

| ID | Task | Size | Depends on |
|---|---|---|---|
| E01-T1 | Monorepo skeleton | S | — |
| E01-T2 | Remove I/O and file coupling from domain code | M | E01-T1 |
| E01-T3 | Typed `SourceRef` provenance | M | E01-T2 |
| E01-T4 | Money and quantity types | M | E01-T2 |
| E01-T5 | Serbian validators (PIB, MB, account, model 97) | S | E01-T1 |
| E01-T6 | Remove sorted-input and single-location assumptions | S | E01-T2 |

---

### E01-T1 — Monorepo skeleton

**Goal:** Set up the workspace layout the whole product will live in.

**Why:** The prototype is one flat `src/` folder with one entry point (`src/index.ts`). Production needs separate deployables (API, worker, web) that share domain code without copying it.

**Scope:**
- npm (or pnpm) workspaces. Layout:
  - `packages/domain` (pure business logic)
  - `packages/agents` (agent runtime, see [E02](E02-agent-runtime.md))
  - `packages/integrations` (SEF, OCR, bank formats; empty for now)
  - `packages/db` (migrations, repositories, see [E03](E03-data-platform-pipeline.md))
  - `apps/api`, `apps/worker`, `apps/web` (empty shells)
- A shared `tsconfig` base; each package has its own `typecheck`, `test` and `build` scripts.
- CI runs typecheck, test and build for every package (extend `.github/workflows/ci.yml`).
- Move the current prototype into `apps/prototype` (or keep it at the root until E01-T2 is done) so the hackathon demo keeps working.

**Reuse / change:**
- `.github/workflows/ci.yml` (extend)
- `tsconfig.json` (split into a base and per-package configs)
- `package.json` scripts

**Acceptance criteria:**
- `npm test` at the root runs every package's tests and they pass.
- `npm run typecheck` and `npm run build` pass for every package.
- `npm run demo` (prototype) still works.

**Dependencies:** none.

**Size:** S

**Risks / open questions:** Pick npm vs pnpm workspaces. Recommendation: npm, since it is already in use; switch only if install times hurt.

---

### E01-T2 — Remove I/O and file coupling from domain code

**Goal:** Every domain function takes plain inputs and returns plain outputs. Data loading moves to repositories (database, in [E03](E03-data-platform-pipeline.md)) or to test fixtures.

**Why:** Today `loadMaster` and `loadCases` in `src/ap.ts` read files. `loadCases` pairs invoices with delivery notes by file name (`faktura-NN` ↔ `otpremnica-NN`). Agreed prices come from the per-invoice purchase register (`nabavne_cene.csv`). `src/report.ts` hard-codes "Kafe Plava Šolja". None of this works for many tenants.

**Scope:**
- Move into `packages/domain`: `src/ap.ts`, `src/documents.ts`, `src/parsing.ts`, `src/findings.ts`, `src/analytics.ts`, `src/planning.ts`, `src/payments.ts`, `src/report.ts`, `src/pdf.ts`.
- Change `matchInvoice(c, purchases, master)` to `matchInvoice({ invoice, receipt, priceLines, supplier, payer, policy })`:
  - `invoice`: `InvoiceDoc` plus its source text or XML reference.
  - `receipt`: our confirmed receiving record (lines, expiry dates); for now built from `NoteDoc`.
  - `priceLines`: agreed price lines valid on the delivery date (later from the price list table in [E07](E07-master-data-onboarding.md); for now built from the register).
  - `supplier`: master data (PIB, name, verified bank accounts).
  - `policy`: tolerances and the short-expiry window (today the `SHORT_EXPIRY_DAYS` constant).
- `decide(c, limitRsd, approved)` takes a policy object and a list of approvals, not a `Set` of strings.
- `missingDocuments` matches register entries to cases by invoice-number key, not by `invoiceText.includes(no)`.
- `buildReport` and the claims prompt get the café or company name as a parameter.
- Keep `src/data/load.ts` only as a test fixture loader that builds the same inputs from `data/`.
- Remove `loadMaster` and `loadCases` from the domain package. Their file-reading logic moves to the fixture loader.

**Reuse / change:**
- `src/ap.ts`: `matchInvoice`, `decide`, `blockingFailures`, `missingDocuments`, `findSupplier` (keep the logic; change the signatures).
- `src/data/load.ts`: becomes `test/fixtures` (or `packages/domain/test/fixtures`).
- `src/report.ts`: `buildReport` (café name parameter).
- `src/agents.ts`: `CLAIMS_WRITER` signature line becomes a parameter (the prompt itself moves in [E02](E02-agent-runtime.md)).

**Acceptance criteria:**
- `grep -r "node:fs" packages/domain/src` returns nothing.
- `test/ap.test.ts` still reports exactly the same blocking failures and amounts at stake per invoice: 3744 (oat drink), 806.4 (Coca-Cola), 5880 (coffee), 2016 (Sprite), 2880 (Jelen). The `decide()` map is unchanged.
- The correction test (matched against the original's register lines) still passes.
- "Plava Šolja" no longer appears in `packages/domain/src`.

**Dependencies:** E01-T1.

**Size:** M

**Risks / open questions:**
- Tests that pin `file:line` source strings. Keep a `formatRef(SourceRef)` that produces the same strings (see E01-T3) so the pins survive.
- `ApCase` is mutable runtime state today (version, history, claim, errors). Separate the pure inputs from the persisted case. The case itself moves to the database in [E03](E03-data-platform-pipeline.md) and [E10](E10-ap-pipeline.md).

---

### E01-T3 — Typed `SourceRef` provenance

**Goal:** Replace `sources: string[]` (`"nabavne_cene.csv:45"`) with a structured reference the UI can open, whatever the source is: UBL XML, PDF text, OCR, a database row or a human edit.

**Why:** "Every number has a source" is the product's core promise (see [../invariants.md](../invariants.md)). In production the sources are XML files from SEF, OCR'd phone photos, database rows and user edits, not lines in local CSVs. A string format can't express all of those, and the web app needs to jump to the exact spot.

**Scope:**
- Define in `packages/domain`:
  ```ts
  type SourceRef = {
    documentId?: string;          // stored document (invoice, note, POS export…)
    sha256?: string;              // hash of the exact bytes cited
    locator:
      | { kind: 'ubl'; xpath: string }
      | { kind: 'line'; n: number }                          // text layer line
      | { kind: 'ocr'; page: number; line: number; bbox: [number, number, number, number] }
      | { kind: 'row'; table: string; id: string; version?: number }
      | { kind: 'user'; userId: string; at: string };
    quote?: string;               // the printed text, when there is one
  };
  ```
- Use it in `Check.sources` (`src/ap.ts`), the analytics rows (`src/analytics.ts`), the planning rows (`src/planning.ts`) and `Finding` (`src/findings.ts`).
- `formatRef(ref): string` for reports and for backward-compatible test pins.
- `unsourcedFigures` and `allowedFigures` keep working on the quoted text and row data. Only the reference type changes.

**Reuse / change:**
- `src/data/load.ts`: `ref()` and `FILES` become a fixture helper that builds `{ kind: 'row', table: 'nabavne_cene', id: '<line>' }`.
- `src/ap.ts`, `src/analytics.ts`, `src/planning.ts`, `src/findings.ts`, `src/report.ts`.

**Acceptance criteria:**
- Every `Check`, analytics row, planning row and finding has at least one `SourceRef`. A test fails if any computed row has an empty `sources` array.
- `formatRef` output matches the old strings for the synthetic dataset, so the existing pins still pass.
- The type is exported for `packages/db` and `apps/web`.

**Dependencies:** E01-T2.

**Size:** M

**Risks / open questions:** Bounding-box coordinates depend on the OCR vendor ([../decisions/005-ocr-vendor.md](../decisions/005-ocr-vendor.md)). Normalise them to page-relative 0–1 values so a vendor switch doesn't break stored refs.

---

### E01-T4 — Money and quantity types

**Goal:** No floating-point money anywhere. Amounts become integer para; quantities and unit prices become decimals.

**Why:** Today amounts are JavaScript numbers (`parseRsd` → `Number`, `round2`). That is acceptable for a demo but not when real payment orders and SEF accept/reject decisions depend on a total being exactly equal. Float drift could hold a clean invoice, or worse, hide a real difference.

**Scope:**
- `Minor`: a branded `bigint` (or a safe integer) for amounts in para (1 RSD = 100 para). Carry the currency code (`RSD`) for later regional expansion.
- Decimal type (decimal.js or similar) for quantities (e.g. 0,5 l, 1,25 kg) and unit prices, which can have more than 2 decimals.
- Rewrite `round2`, `withVat` (net × (1 + rate)), `parseRsd`, the amount-at-stake (`impactRsd`) math in `matchInvoice`, the `line_total` and `invoice_total` checks, and the sums in `analytics.ts` and `planning.ts`.
- Document the VAT rounding rule: per line vs per document, and half-up vs banker's rounding. **verify** how the Serbian SEF UBL profile rounds VAT (per line or per VAT category total).
- Tolerances (`line_total` ± 0.01 today) become policy values in para.

**Reuse / change:**
- `src/documents.ts`: `withVat`, `printedAs`, `numbersIn` (printing stays `sr-RS` formatted: `9.240,00`).
- `src/parsing.ts`: `amountsIn`.
- `src/data/load.ts`: `parseRsd`.
- `src/ap.ts`, `src/analytics.ts`, `src/planning.ts`, `src/payments.ts`.
- See [../decisions/004-money-types.md](../decisions/004-money-types.md).

**Acceptance criteria:**
- The synthetic dataset still produces the pinned figures: PNL 30.079,68 → −16.998,72; espresso margin 88,75 % → 84,42 %; period net revenue 533.120,00.
- Property-based tests: for random lines, the sum of line totals equals the computed document total under the documented rounding rule.
- No `number`-typed money fields remain in the public domain types (a type-level test or lint rule).

**Dependencies:** E01-T2.

**Size:** M

**Risks / open questions:**
- Suppliers' invoicing software may round differently from us. Keep the tolerance configurable per company and report rounding-only differences as warnings, not holds.
- Performance of decimals in analytics over months of POS data. Measure; if it hurts, aggregate in SQL ([E15](E15-pos-analytics-digest.md)).

---

### E01-T5 — Serbian validators (PIB, MB, account, model 97)

**Goal:** Pure, tested validation functions for Serbian identifiers, used in onboarding, matching and payment export.

**Why:** Today the bank account check (`bank_account` in `src/ap.ts`) is only a regex (`^\d{3}-\d{13}-\d{2}$`) plus equality with master data. The sample accounts are placeholders that would fail mod-97. A supplier changing its account is the classic invoice-fraud pattern, so the account must be validated properly. PIB has a check digit too, and we currently don't verify it.

**Scope:**
- `validatePib(pib)`: 9 digits; check digit per ISO 7064 MOD 11,10 (**verify** against a few known public PIBs, e.g. state institutions).
- `validateMb(mb)`: 8 digits with a check digit. **verify** the exact MB algorithm (believed to be a mod-11 variant).
- `normalizeAccount(input)`: accept `160-5100000000001-23`, `160510000000000123` and the short form with leading zeros dropped in the middle part; return the 18-digit form `BBB-AAAAAAAAAAAAA-KK`.
- `validateAccount(account)`: control digits = 98 − (first 16 digits × 100 mod 97) (ISO 7064 MOD 97-10).
- `model97(reference)`: compute and check control digits for "poziv na broj" under model 97 (numeric only). **verify** the exact model 97 rules (digits only, maximum length) in the NBS rules for payment orders.
- Export these from `packages/domain/validation`.

**Reuse / change:**
- `src/ap.ts`: the `ACCOUNT` regex and the `bank_account` check use `normalizeAccount` + `validateAccount`.
- `src/payments.ts`: `buildPaymentCsv` still leaves `model` empty when the reference has letters (current behaviour), but uses `model97` when the reference is numeric.

**Acceptance criteria:**
- Unit tests with known-valid and known-invalid numbers for each validator (sourced from public documents; each test cites where its sample number comes from).
- An invoice with a correctly formatted but mod-97-invalid account fails the `bank_account` check.
- The synthetic test data is updated to valid accounts (or the tests explicitly mark the placeholders as invalid) so `test/ap.test.ts` stays meaningful.

**Dependencies:** E01-T1.

**Size:** S

**Risks / open questions:** The MB algorithm and model 97 limits must be confirmed from official sources before use (listed in [../open-questions.md](../open-questions.md)).

---

### E01-T6 — Remove sorted-input and single-location assumptions

**Goal:** Analytics and planning give correct results no matter how the input rows are ordered, and they work per location.

**Why:** `weeklyTrend`, `periodResult` and `salesByPeriod` take the period bounds from `ds.sales[0]` and `ds.sales.at(-1)`, so they assume sales are sorted by time. Rows from a database or from several POS imports won't come sorted. The prototype also assumes one café, but agency clients may have several locations.

**Scope:**
- Each analytics or planning function sorts (or validates the order of) its own inputs, or takes explicit `from` / `to` period bounds.
- Add a `locationId` dimension to `Sale` and the lots; functions filter by location or aggregate across locations explicitly.
- Dates: make the time zone explicit (Europe/Belgrade for business days; ISO dates stored as dates, not as UTC midnights).

**Reuse / change:**
- `src/analytics.ts`: `weeklyTrend`, `periodResult`, `stockCheck`.
- `src/planning.ts`: `salesByPeriod`, `dailyDemand`, `demandStats`, `lotRisk`, `replenishment`.

**Acceptance criteria:**
- Tests feed the synthetic sales shuffled and get identical results.
- A two-location test fixture produces separate per-location results and a correct company total.
- A test with sales around midnight lands them on the correct Belgrade business day.

**Dependencies:** E01-T2.

**Size:** S

**Risks / open questions:** Cafés that stay open past midnight may define the business day differently from the calendar day. Make the day cut-off a location setting (default 00:00).
