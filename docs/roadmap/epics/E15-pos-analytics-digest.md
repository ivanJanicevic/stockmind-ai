# E15 — POS ingestion, analytics, planning & weekly digest

**Phase:** 2 (analytics & owner value) · **Depends on:** E01, E02, E03, E09, E12 · **Owner:** Dev A (domain/pipeline), with Dev C for UI

## Goal
Bring back the prototype's owner insights on real data: stock vs deliveries, demand trends, supplier price rises, margins, profit by product, expiry risk by lot, promotion candidates and reorder suggestions. Compute them nightly per company and location from POS data and confirmed receipts, and send owners a short weekly digest with sources.

## Why now
Phase 1 sells to the agency (AP and payments). Phase 2 gives the café owner a reason to want the product and to push their agency to use it. Most of the logic already exists and is tested in `src/analytics.ts` and `src/planning.ts`. The work is getting real data in and running it on a schedule.

## Exit criteria
- POS data from at least 2 POS vendors imports nightly or weekly for pilot cafés.
- Nightly snapshots per company/location reproduce the synthetic dataset's pinned figures when run on the seeded demo tenant.
- Owners receive a weekly Serbian digest with 3–5 priorities; every figure links to its source rows.
- Every planning row keeps its label: **[FACT]**, **[FORECAST]** or **[RECOMMENDATION]**. No discount effect on sales volume is ever estimated.
- Recipes created by an agent are marked "assumption" until the owner confirms them, and analytics show recipe coverage.

## Tasks
| ID | Task | Size | Depends on |
|---|---|---|---|
| E15-T1 | POS import adapters + column mapping | L | E03-T5, E02-T1 |
| E15-T2 | Products and recipes | M | E15-T1, E07-T4 |
| E15-T3 | Nightly analytics and planning snapshots | M | E15-T1, E15-T2, E01-T4 |
| E15-T4 | Analyst and digest agents on snapshots | M | E02, E15-T3 |
| E15-T5 | Owner insights UI and weekly email digest | M | E15-T4, E12-T1 |
| E15-T6 | Physical stock counts | M | E15-T3 |
| E15-T7 | GL account (konto) suggestion for month-end export | S | E13-T5 |

### E15-T1 — POS import adapters + column mapping
**Goal:** Get receipt-level sales from each café's POS into `pos_receipt_line`, reliably and without duplicates.

**Why:** All analytics depend on sales. The prototype reads one fixed CSV (`promet_2026-11-26_do_2026-12-25.csv`).

**Scope:**
- Import paths, in order of priority:
  1. Vendor CSV/XLSX exports uploaded by the bookkeeper or owner.
  2. Scheduled vendor exports by email or SFTP, if a vendor supports it.
  3. Vendor APIs later.
  (**verify** whether any taxpayer-facing portal or API gives receipt-level journals; otherwise vendor exports only.)
- A column-mapping wizard for unknown formats: the `map_columns` agent proposes a mapping from the header and sample rows, the bookkeeper confirms, and the mapping is saved per location. After that the import is deterministic code.
- Rules:
  - Count sales; subtract refunds; exclude training, copy and pro-forma receipts (**verify** the ESIR receipt types and transaction types and how vendors label them).
  - Map tax labels to VAT rates. The sample uses Cyrillic Ђ for 20 % and Е for 10 % (**verify** the full ESIR tax label → rate mapping).
  - Deduplicate by PFR receipt number + line number. Re-importing the same file changes nothing.
  - Keep the source row (file, line) for provenance.
- Store the original file in object storage (E03-T3).

**Reuse / change:**
- `loadSales`, `parseRsd` and the row mapping in `src/data/load.ts`: move into a POS import package; the refund detection (`/refund/i`) becomes per-vendor mapping.
- `readCsv` keeps the 1-based line number for sources; keep that behaviour.

**Acceptance criteria:**
- Importing the synthetic POS CSV gives 2000 lines and the control totals in `data/README.md` (net 533.120,00; card 313.710 / cash 219.410).
- Re-importing the same file twice gives the same row count (idempotency test).
- A refund reduces quantity and revenue for its product (unit test).
- A file with an unknown tax label fails the import with a clear message; it never guesses.

**Dependencies:** E03-T5 (repositories building `Dataset`), E02-T1 (agent tasks).

**Size:** L

**Risks / open questions:** Many POS vendors with different exports. Pick the 2–3 most used among pilot cafés (from E14-T2) (**verify** POS vendor market share among cafés).

### E15-T2 — Products and recipes
**Goal:** Link POS articles to products and products to the stock items they consume (recipes / normativi).

**Why:** Book stock, unit cost and margins all come from recipes. Wrong recipes mean wrong insights. This is the biggest source of error in the analytics.

**Scope:**
- Product list from POS articles (code, GTIN, name, sale price incl. VAT, VAT rate, group), with price history.
- Recipe editor: product → items with quantity and unit. Bottled drinks map 1:1 to the delivered item.
- Agent-drafted recipes (from the product name and the café's item list) are saved with `provenance = assumption` and shown with a warning badge until the owner confirms them.
- Recipe coverage per location: the share of revenue from products with confirmed recipes. Analytics show it next to every figure that depends on recipes.

**Reuse / change:**
- `loadRecipes` and the `Component` model in `src/data/load.ts` (`faktor` for unit conversion, `naziv_otpremnica` for 1:1 items) become the DB model.
- `normativi.json` concepts map to `recipe_line` and `supplier_item.factor` (E07-T4).

**Acceptance criteria:**
- The synthetic `normativi.json` imports into the tables and analytics on it equal the file-based figures.
- A product with an unconfirmed recipe is flagged in every analytics view that uses it.

**Dependencies:** E15-T1, E07-T4.

**Size:** M

**Risks / open questions:** Owners won't type 30 recipes. The agent draft + one-tap confirm is the bet; measure the confirmation rate.

### E15-T3 — Nightly analytics and planning snapshots
**Goal:** Run the existing analytics and planning code per company and location every night and store the results with sources.

**Why:** This is the prototype's value, made repeatable and multi-tenant.

**Scope:**
- A pg-boss scheduled job per company/location: build a `Dataset` from the database (E03-T5) → run the functions below → write `analytics_snapshot` rows (kind, period, rows with `SourceRef`s, `computed_at`, `code_version`).
- Reused functions (pure, take a `Dataset`):
  - From `src/analytics.ts`: `stockCheck` (stock vs deliveries, oversell), `weeklyTrend` (weekly demand per product), `priceChanges` (supplier price rises) and `splitDate`, `unitMargins` (margin before/after price rises), `periodResult` (P&L run-rate and operating cost changes), `unitCost` and `priceRow` (helpers).
  - From `src/planning.ts`: `salesByPeriod`, `productProfit`, `periodComparison`, `buildLots` (from confirmed receipts with expiry), `dailyDemand` / `demandStats`, `lotRisk` (FEFO expiry risk), `promotionCandidates`, `replenishment`, `recommendationLines`, `buildRecommendationsCsv`, `buildSalesCsv`.
- Data source changes:
  - Deliveries come from confirmed receipts (E09), not the purchase register.
  - Lot expiry comes only from a confirmed receipt line. A delivery with no expiry recorded gets "unknown expiry", never an invented one (same rule as today with verified notes).
  - Operating costs come from `recurring_expense` + non-goods invoices instead of `troskovi.csv`.
  - Planning parameters (lead time, safety days, review period) come from `planning_params` with provenance `user | default`. Without parameters, no order quantities are produced (same rule as today).
- Labels kept on every row: **[FACT]** (computed from data), **[FORECAST]** (projected from recent demand), **[RECOMMENDATION]** (proposed action), each with source and limitations.
- No discount effect on sales volume is estimated: promotion candidates give the required daily sales and the maximum discount that stays above cost, never a predicted uplift. Keep this until we have real promotion history.
- Stock is always a book estimate (deliveries − recipe use), labelled as such, until physical counts exist (T6).

**Reuse / change:**
- `src/analytics.ts` and `src/planning.ts` unchanged except for E01 work: money types (E01-T4), `SourceRef` instead of `FILES`/`ref` strings (E01-T3), and no sorted-input assumption (E01-T6).
- `PLANNING_RULES` in `src/planning.ts` becomes per-company settings with the current values as defaults.

**Acceptance criteria:**
- On the seeded synthetic tenant, the snapshot figures equal the pinned test values: Tonic oversold 28 vs 24 with first oversell at the right POS row; Karamel latte weekly 39/27/22/7; espresso margin 88,75 % → 84,42 %; run-rate 30.079,68 → −16.998,72; espresso first in profit (48.701,75).
- A location with no planning parameters gets no order quantities, and the row says why.
- A lot without a recorded expiry has status `unknown_expiry`.
- The job is idempotent per (location, date, code_version).

**Dependencies:** E15-T1, E15-T2, E01-T4.

**Size:** M

**Risks / open questions:** Floats → decimals (E01-T4) may move figures by a para. Decide the rounding rule before pinning new values.

### E15-T4 — Analyst and digest agents on snapshots
**Goal:** Agents interpret the computed rows and write findings and a weekly digest. They never compute numbers.

**Why:** Owners want "what should I do this week", not tables.

**Scope:**
- Weekly job: Stock, Sales and Margin & Cost analysts and the Inventory Planner run on the latest snapshot rows; then the Reviewer/digest agent picks 3–5 priorities.
- Every finding cites row ids; every figure must be in the cited row. Findings that fail are rejected and stored with the reason (as today).
- The digest summary and actions go through the same guard.
- One run per company per week (idempotency key `digest:company:iso-week:snapshot-hash`). No agent triggers another; the job orchestrator starts them in order.

**Reuse / change:**
- Prompts and schemas `STOCK_ANALYST`, `SALES_ANALYST`, `MARGIN_ANALYST`, `INVENTORY_PLANNER`, `REVIEWER` from `src/agents.ts` (as versioned tasks from E02-T1). Remove the hard-coded café name.
- `parseFindings`, `parseReview`, `allowedFigures` from `src/findings.ts`; `unsourcedFigures` from `src/parsing.ts`.

**Acceptance criteria:**
- A finding with a figure that isn't in its cited row is rejected (existing `test/findings.test.ts` behaviour, now on snapshot rows).
- Agent cost per company per week is recorded in `agent_call` and stays under the budget from E02-T3.
- If all findings are rejected, no digest is sent and the owner sees the computed tables only.

**Dependencies:** E02 (runtime, budgets), E15-T3.

**Size:** M

**Risks / open questions:** Digest quality on sparse data (small cafés, few products). Add a "nothing notable this week" path instead of forcing 3 priorities.

### E15-T5 — Owner insights UI and weekly email digest
**Goal:** Owners see insights in the PWA and get a weekly email.

**Why:** Delivery is what makes the analytics count.

**Scope:**
- PWA "Insights" tab: the digest priorities, then sections for stock and expiry, sales trends, margins and price rises, profit by product, reorder suggestions.
- Every figure is tappable → source rows (POS line, receipt line, invoice line, price list row).
- Label badges for [FACT] / [FORECAST] / [RECOMMENDATION], and a short "limitations" note where the section has them (e.g. book stock, partial months not compared).
- Weekly email (Monday morning): the 3–5 priorities with links. Disclaimer: decision support, not financial advice (final wording from E06-T5).
- Bookkeeper sees the same insights per client (read-only).

**Reuse / change:** Section logic of `planningSection` and `buildReport` in `src/report.ts` as view models; insights views in `src/dashboard.ts` as design reference.

**Acceptance criteria:**
- Every figure in the UI resolves to at least one source row (automated check over the API response).
- The email renders in Gmail and Outlook web and on mobile.

**Dependencies:** E15-T4, E12-T1.

**Size:** M

**Risks / open questions:** None major.

### E15-T6 — Physical stock counts
**Goal:** Let staff enter periodic counts so book stock can be reconciled and shrinkage detected.

**Why:** Book stock (deliveries − recipe use) drifts. Counts turn it into reconciled stock and create real shrinkage findings.

**Scope:**
- Count entry per location in the staff PWA: pick items (or all), enter counted quantity.
- Variance = counted − book, valued at the current price; shown as a FACT with both sources.
- After a count, book stock restarts from the counted quantity.
- Optional: recurring count reminders (weekly for high-value items like coffee and alcohol).

**Reuse / change:** Extends `stockCheck` in `src/analytics.ts` and `buildLots` in `src/planning.ts` to start from an opening count.

**Acceptance criteria:**
- Unit test: after a count, stock and lot remaining quantities start from the counted values.
- The variance appears as a finding candidate for the Stock Analyst.

**Dependencies:** E15-T3.

**Size:** M

**Risks / open questions:** Staff discipline. Start with a handful of high-value items.

### E15-T7 — GL account (konto) suggestion for month-end export
**Goal:** Suggest a GL account (konto) per invoice line or supplier for the accounting export.

**Why:** Saves the bookkeeper the coding step, which is repetitive per supplier.

**Scope:**
- Agent proposes a konto from the agency's chart of accounts for each new supplier/item. The bookkeeper confirms once; after that a deterministic rule is learned per supplier/item.
- Shown as a column in the export (E13-T5); never applied without a confirmation.

**Reuse / change:** New agent task (E02-T1 pattern). No prototype code.

**Acceptance criteria:**
- After confirmation, the same supplier's next invoice gets the konto by rule, with no agent call.
- An unconfirmed suggestion is marked as such in the export.

**Dependencies:** E13-T5.

**Size:** S

**Risks / open questions:** Chart of accounts differs per agency (**verify** whether pilot agencies use the standard Serbian chart of accounts with their own sub-accounts).

Related: [../architecture.md](../architecture.md), [../invariants.md](../invariants.md), [../client-flow.md](../client-flow.md) (section E), [../serbia-integrations.md](../serbia-integrations.md), [../open-questions.md](../open-questions.md).
