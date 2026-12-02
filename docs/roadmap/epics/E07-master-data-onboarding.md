# E07 — Master data and client onboarding

**Phase:** 1 (MVP for pilot agencies) · **Depends on:** E01, E03, E04 (E08-T2 for bootstrap) · **Owner:** dev A (data model), dev C (screens via E11-T4)

## Goal
A bookkeeper can onboard a new client company in 30–60 minutes and end up with everything the three-way match needs: verified company identity, suppliers with confirmed bank accounts, agreed prices with validity dates, items mapped to supplier codes with unit conversion, recurring expenses and an approval policy.

## Why now
The match is only as good as its reference data. Today that data is four static files for one café (`data/dobavljaci.json`, `data/nabavne_cene.csv`, `data/normativi.json`, `data/planiranje.json`). Agreed prices are taken from a per-invoice purchase register, which doesn't exist in a real café. Without real master data every invoice either holds (`no_agreed_price`) or passes unchecked. See [client-flow.md](../client-flow.md) section B.

## Exit criteria
- A company can be created by PIB (checksum validated) with locations, VAT status and a default policy.
- Suppliers and their bank accounts exist per company. An account change seen on an invoice always holds the invoice until a person confirms it.
- The `price`, `no_agreed_price` and `vat_rate` checks read a price-list line that is valid on the delivery date, not the purchase register.
- Supplier items map to internal items with a unit factor. Exact code matches are reused automatically.
- For a company with SEF history, a bootstrap proposes suppliers, accounts, items and baseline prices, and a person confirms them in bulk.
- Every master-data change is in the audit log with user and time ([invariants.md](../invariants.md)).

## Tasks
| ID | Task | Size | Depends on |
|---|---|---|---|
| E07-T1 | Company onboarding wizard | M | E04-T2, E01-T5 |
| E07-T2 | Suppliers and bank accounts with change workflow | M | E03-T1, E01-T5 |
| E07-T3 | Price lists with validity dates | M | E01-T2, E03-T1 |
| E07-T4 | Items, supplier items and unit conversion | M | E02-T1, E03-T1 |
| E07-T5 | Bootstrap master data from SEF history | M | E08-T2, E08-T3, T2–T4 |
| E07-T6 | Price-list extraction agent | M | E02-T1, T3 |

### E07-T1 — Company onboarding wizard
**Goal:** a guided flow that creates a `company` with its locations and policy defaults.

**Why:** onboarding speed is a sales argument with agencies; a messy setup produces false holds for weeks.

**Scope:**
- Step 1, identity: PIB (validated with the MOD 11,10 checksum from E01-T5), MB, legal name, address, VAT payer flag. Prefill from a public register only if machine access exists (**verify**: APR / NBS lookup terms).
- Step 2, payer bank account(s): validated with mod-97, one marked default for payment orders.
- Step 3, locations (venues): name, address. Each location later gets receivers and POS.
- Step 4, policy defaults (`company.approval_policy`): approval limit in RSD (default 50.000, as `APPROVAL_LIMIT_RSD` today), approvers, price tolerance (default 0), whether invoices below the limit still need owner approval.
- Step 5, connect SEF (hands over to E08-T1) and invite the owner and staff (E04-T3).
- The wizard can be left and resumed. A checklist shows what is still missing ("no price list yet", "SEF not connected").

**Reuse / change:** `src/config.ts` `loadConfig` (approval limit default) becomes a per-company policy. `validatePib`, `validateAccount` from E01-T5.

**Acceptance criteria:**
- An invalid PIB or account number is rejected with a clear Serbian message.
- The same PIB cannot be added twice within one organization.
- A company with no policy cannot reach the matching step (defaults are always written).
- Every step writes an `audit_log` row.

**Dependencies:** E04-T2 (roles), E01-T5 (validators).

**Size:** M

**Risks / open questions:** whether agencies want to bulk-import companies from a spreadsheet (likely yes for 40 clients; add CSV import if the pilot asks).

### E07-T2 — Suppliers and bank accounts with change workflow
**Goal:** per-company suppliers with verified bank accounts, and a fraud-safe workflow when an account changes.

**Why:** a changed bank account on an invoice is the classic invoice-fraud pattern. Today the `bank_account` check in `matchInvoice` compares the invoice account with a single value from `data/dobavljaci.json`; there is no history and no confirmation step.

**Scope:**
- `supplier` (company-scoped): PIB, MB, name, emails for claims, phone, default lead time.
- `supplier_bank_account`: account (normalised 18 digits), status `confirmed | pending_confirmation | retired`, `verified_by`, `verified_at`, `source_ref` (which invoice or document showed it).
- A new account seen on an invoice creates a `pending_confirmation` row. The `bank_account` check fails until a person (bookkeeper; optionally owner too, per policy) confirms it, with a note on how it was confirmed (for example "called supplier").
- Supplier merge (same PIB entered twice) and archive.
- Claim recipient email per supplier (used by E10-T5).

**Reuse / change:** `src/ap.ts` `findSupplier`, `ACCOUNT` regex and the `bank_account` check. Replace `loadMaster` with a supplier repository. `validateAccount` (mod-97) from E01-T5.

**Acceptance criteria:**
- An invoice whose account differs from every confirmed account for that supplier is always `held`, whatever the policy.
- Confirming the account re-runs the match for affected open cases (event to E10-T1).
- An account that fails mod-97 can never be confirmed.
- Account history (who confirmed, when, from which document) is visible on the supplier.

**Dependencies:** E03-T1, E01-T5.

**Size:** M

**Risks / open questions:** some suppliers legitimately have several accounts at different banks; the model supports many confirmed accounts.

### E07-T3 — Price lists with validity dates
**Goal:** agreed prices per supplier item with valid-from/valid-to, used by the price checks.

**Why:** the current `price` and `no_agreed_price` checks look up `nabavne_cene.csv` by invoice number. That file is the café's own purchase register, which a real client doesn't keep in this form. Real agreements are price lists, emails or "same as last time".

**Scope:**
- `price_list` (supplier, name, valid_from, valid_to, source document) and `price_list_line` (supplier code, `item_id`, unit, price excl. VAT, VAT rate, optional tolerance).
- Lookup rule: the line valid on the delivery date (from the confirmed receipt; invoice date if there is no receipt).
- Import from CSV/XLSX with a column-mapping step (manual mapping in MVP; `map_columns` agent can come later).
- Manual editing in the UI; every change versioned.
- Per-company tolerance (absolute or %) in the policy; a line-level override wins.

**Reuse / change:** `src/ap.ts` `matchInvoice` price, `no_agreed_price` and `vat_rate` checks get `priceLines` as input instead of `purchases.filter(invoiceNo)` (signature from E01-T2). `src/analytics.ts` `priceRow` / `priceChanges` later read price history from invoices, not from this table.

**Acceptance criteria:**
- A price change effective on the 15th applies to deliveries from the 15th and not before (test).
- An invoice line with no valid price-list line produces `no_agreed_price` (blocking, as today).
- Within tolerance → check passes and the difference is shown as information.
- The synthetic café's agreed prices, seeded as a price list, reproduce the README decision table.

**Dependencies:** E01-T2, E03-T1.

**Size:** M

**Risks / open questions:** many cafés have no written price list. Bootstrap (T5) is the realistic default; the UI must make "baseline from last invoice" clearly different from "agreed in writing".

### E07-T4 — Items, supplier items and unit conversion
**Goal:** one internal item can be bought from several suppliers under different codes and pack sizes.

**Why:** the prototype links items by name strings and by `faktor` in `data/normativi.json` (for example 1 kg coffee pack = 1000 g in recipes). `mleko_trajno` already has codes from two suppliers. Analytics, lots and replenishment all depend on this mapping.

**Scope:**
- `item` (internal: name, recipe unit, VAT rate, perishable flag, `tracks_expiry`).
- `supplier_item` (supplier, supplier code, supplier name text, purchase unit, `factor` to the item unit, `item_id`).
- Auto-mapping: exact supplier code seen before → same item.
- `map_items` agent task: proposes an item for unmapped lines with a confidence and the quoted invoice line. The bookkeeper confirms in bulk. The agent never creates items silently.
- Bulk-confirm UI lives in E11-T4.

**Reuse / change:** concepts from `src/data/load.ts` `loadRecipes` (`faktor`, `naziv_otpremnica`, `sifre_dobavljaca`) and `matches()` in `src/analytics.ts` / `src/planning.ts`. Agent task built on the E02-T1 interface.

**Acceptance criteria:**
- After one confirmation, the same supplier code on the next invoice maps automatically.
- An unmapped line does not block the AP match (the match uses supplier codes) but shows in the onboarding checklist and blocks analytics for that item.
- `map_items` proposals are stored with `agent_call_id` and are never applied without a user action.

**Dependencies:** E02-T1, E03-T1.

**Size:** M

**Risks / open questions:** supplier codes are missing on some invoices; fall back to name + unit matching and require confirmation.

### E07-T5 — Bootstrap master data from SEF history
**Goal:** turn 3–6 months of backfilled SEF invoices into proposed suppliers, accounts, items, baseline prices and recurring expenses.

**Why:** this is how onboarding fits in an hour instead of a week of typing.

**Scope:**
- Suppliers from UBL seller party (PIB, name), accounts from payment means (**verify**: where the account sits in the Serbian UBL profile).
- Supplier items from invoice lines (code, name, unit).
- Baseline price per supplier item: last invoiced price, plus the observed range, proposed as a price list marked `source = bootstrap`.
- Recurring expenses: suppliers invoicing roughly the same amount monthly with no goods (rent, utilities, telecom) → `recurring_expense` proposal with expected amount and tolerance.
- One review screen: accept all / accept per supplier / edit.

**Reuse / change:** UBL parser (E08-T3) output `InvoiceDoc`; `src/analytics.ts` `priceChanges` logic can flag price jumps inside the history ("baseline may already include a rise").

**Acceptance criteria:**
- Nothing proposed is active until a person accepts it.
- Bootstrap prices are visibly labelled as "baseline from invoice history, not a written agreement" in the case evidence.
- Running bootstrap twice does not duplicate suppliers or items (idempotent by PIB / supplier code).

**Dependencies:** E08-T2, E08-T3, E07-T2, E07-T3, E07-T4.

**Size:** M

**Risks / open questions:** a baseline taken from history can bake in an overcharge that was already happening; show the price range and let the owner confirm the real agreed price.

### E07-T6 — Price-list extraction agent
**Goal:** read supplier price lists (PDF, Excel, photo) into price-list lines with quotes.

**Why:** some suppliers send price lists as PDFs every quarter; typing them is the step bookkeepers will skip.

**Scope:**
- `extract_price_list` agent task with a strict schema: rows of `{code, name, unit, price, vatRate}` each as `{value, quote}`.
- Verification by code: every quote must be a whole line of the extracted text and every value a printed token (same rules as `verifyInvoice`).
- Review grid: the bookkeeper or owner confirms rows; unverified rows are highlighted, never imported silently.
- Excel files are parsed deterministically when columns are clear; the agent only proposes the column mapping.

**Reuse / change:** `src/documents.ts` `checkLine`, `isWholeLine`, `printedAs`; `src/parsing.ts` `sourced`, `quoteInSource`; `src/pdf.ts` `pdfText` for text PDFs; OCR text layer from E09-T2 for scans.

**Acceptance criteria:**
- On a golden set of 10 price lists, ≥ 95 % of confirmed rows match the document exactly.
- A row whose quote is not on the document is rejected (test).
- Imported rows reference the source document and page/line.

**Dependencies:** E02-T1, E07-T3 (E09-T2 for scanned lists).

**Size:** M

**Risks / open questions:** can slip to late Phase 1 if pilots mostly have no written price lists. Price lists often hold rebates/discount tiers; MVP stores the net price only.
