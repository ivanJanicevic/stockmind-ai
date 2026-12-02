# Client flow: what our users actually do

This document describes the real, end-to-end flow the product must support. Everything else in the roadmap serves it.

Every step is tagged:
- **[D]** deterministic code: always the same result, no AI.
- **[A]** agent proposal: an LLM suggests something, and a verifier or a person checks it before it counts.
- **[H]** human decision: recorded with the user's identity in the audit log.

## Who the users are

| Role | Who | What they want |
| --- | --- | --- |
| Agency admin | Owner of the bookkeeping agency | Serve more clients with the same staff and no mistakes. Sees all clients, manages staff and billing. |
| Bookkeeper | Agency employee, 20–50 assigned companies | One inbox across all clients. Never miss a SEF deadline. Never pay a wrong invoice. Close the month fast. |
| Client owner / approver | Café or shop owner | Approve big payments from the phone in 10 seconds. Know when a supplier overcharged. See weekly where money is leaking. |
| Receiver | Café staff, waiter or barista | Confirm a delivery in under a minute, from the phone, while the driver waits. |

## A. Agency onboarding (once)

1. The agency signs up, accepts the terms of service and the data processing agreement (the signed copy is stored), and turns on MFA. **[H]**
2. The admin invites bookkeepers. **[H]**

Phase 1: we do this with each pilot agency by hand. Self-serve comes in [E16](epics/E16-commercial-ops-scale.md).

## B. Onboarding a client company (target: 30–60 minutes per company)

1. **Add the company by PIB.** The checksum is validated and the bookkeeper sets the VAT-payer flag and name. **[D]** Prefill from a public register, if its terms allow (**verify**, see [open-questions](open-questions.md)).
2. **Connect SEF.** An authorized person creates a SEF API key for the company and pastes it in. We test it against SEF and store it encrypted. **[H] + [D]** Whether an agency can act for many companies with delegated access is a key open question (**verify**).
3. **Backfill 3–6 months of purchase invoices from SEF.** **[D]**
   - From the UBL we derive the supplier list (PIB, name, bank account). **[D]**
   - The bookkeeper confirms every supplier bank account, which is validated with mod-97. **[H] + [D]**
4. **Agreed prices**, by one or both routes:
   - Upload a supplier price list (Excel or PDF). `extract_price_list` reads it **[A]**, then the bookkeeper or owner confirms the rows. **[H]**
   - **Bootstrap:** propose the last invoiced price per supplier item as the baseline **[D]**, then the owner confirms. **[H]** Many cafés have no written price list, so this will be the common route.
5. **Item mapping.** Supplier invoice lines are mapped to our items, with unit conversion (for example 1 pack = 6 bottles). `map_items` proposes **[A]** and the bookkeeper confirms in bulk **[H]**. Exact supplier-code matches are learned and reused. **[D]**
6. **Recurring expenses** (rent, electricity, telecom): expected amount and tolerance, proposed from history **[D]** and confirmed **[H]**.
7. **Policy.** **[H]**
   - approval limit in RSD;
   - who approves;
   - price tolerance;
   - which suppliers need no delivery confirmation (two-way match, e.g. utilities).
8. **Locations and people.** Add the café locations, invite the owner as approver and the staff as receivers. **[H]**
9. **Shadow mode for 2 weeks.** StockMind checks everything while the bookkeeper works as before. Afterwards a comparison report shows what we would have held and why. **[D]** This builds trust and gives us our false-hold rate before anyone relies on us.

## C. Daily flow

### C1. Invoice arrives in SEF
- SEF is synced every 15 minutes per company. **[D]**
- The UBL XML is parsed into an invoice; there is no AI and no OCR on this path. **[D]**
- Duplicate check: same supplier and number, or same supplier, amount and date. **[D]**
- A case is found or created. **[D]**
- The SEF deadline for accepting or rejecting is tracked. **[D]** (The exact legal deadline is **verify**.)

### C2. Goods arrive at the café (the most important human step)
1. A staff member opens the StockMind PWA and photographs the delivery note (one or more pages).
2. OCR turns the photo into text with positions. **[D / OCR vendor]**
3. `extract_note` reads the lines, codes, quantities and expiry dates. **[A]**
4. `verifyNote` checks every value against the OCR text, so nothing is invented. **[D]**
5. Staff see a pre-filled receipt and either confirm it ("all as on the note") or correct the quantities if something is short or damaged. **[H]**
6. Staff add expiry dates for items flagged as perishable. **[H]**
7. The receipt is confirmed and becomes **immutable**. **[H]**

Target: under 60 seconds for a 10-line note on a mid-range Android phone, and it works offline.

If no photo is taken, the staff member or bookkeeper can record "received as invoiced" with an explicit tap. This is flagged, and the policy decides whether the owner must approve it. **[H]**

### C3. Invoices that are not in SEF
Non-VAT-payer suppliers, foreign suppliers and some utilities. **[D/A]**
- They arrive by forwarding to a per-company e-mail inbox, or by upload.
- Text PDFs are read with `pdfText` **[D]**; scans go through OCR.
- `extract_invoice` reads the result **[A]** and `verifyInvoice` checks every value against the text **[D]**.

### C4. Pairing
- Invoices and receipts are paired by supplier PIB plus delivery-note number. **[D]**
- If the invoice carries no reference, the system proposes candidates: same supplier, nearby dates, overlapping items. **[D]** The bookkeeper confirms. **[H]**
- Utilities and other recurring expenses are matched two-way: invoice against the expected amount and tolerance. **[D]**

### C5. Match and decision **[D]**
The prototype's 19 checks run, plus the new ones:
- duplicate invoice;
- agreed price from the price list valid on the delivery date, within tolerance;
- bank account changed;
- two-way recurring-expense match.

Result: `held`, `needs_approval` or `ready`. The match re-runs automatically whenever any input changes: receipt confirmed, price list edited, correction received, bank account confirmed.

### C6. The bookkeeper's inbox (across all assigned companies)
Sorted by SEF deadline, then due date, then amount at stake. Opening a case shows invoice lines | receipt lines | agreed prices side by side, and every figure links to its source (the XML field, the photo region, the price-list row).

- **Held:**
  - `draft_claim` writes a Serbian claim letter. It contains only figures from the documents (guarded by `unsourcedFigures`), and it is drafted only if our own reading verified. **[A]**
  - The bookkeeper edits and sends it (Phase 1: copy or mailto; later in-app with tracking). **[H]**
  - The bookkeeper rejects the invoice in SEF with a reason prefilled from the failed checks **[H]**, or waits for a corrected invoice or credit note.
  - A correction re-matches against the **same** receipt. **[D]**
- **Ready:** accept in SEF with one click, or bulk-accept several ready invoices. **[H]**

### C7. Owner approval
- Above the company's limit, or always if the policy says so.
- The owner gets an e-mail or push notification and opens a mobile card:
  - a plain-Serbian summary, from `explain_hold` or a summary agent, guarded **[A]**;
  - the evidence;
  - approve or reject, with a comment. **[H]**
- Large amounts can require a second confirmation (step-up).
- **An approval can never release a held invoice.**

### C8. Payment run (weekly or as needed)
1. The bookkeeper selects ready and approved cases by due date and creates a batch. **[H]**
2. Output, depending on the client's bank:
   - an e-banking import file **[D]** (formats differ per bank, **verify**), or
   - IPS QR codes and a payment list, so the owner pays from mobile banking. **[D]**
3. The batch is marked paid by hand. In Phase 3 this happens automatically from bank statements. **[H]**

We never send money ourselves.

## D. Month end
1. **Period checklist.** **[D]**
   - Every SEF invoice has an action (accepted, rejected, or held with a reason).
   - Missing documents in both directions: receipts with no invoice and invoices with no receipt (today's `missingDocuments`, rebuilt).
   - Open holds.
   - Unpaid invoices that are due.
2. **Export to the accounting software.** **[D]**
   - a purchase-invoice list (KUF-style) with case status and approval trail;
   - the document PDFs and XMLs;
   - the receipts.

   Optional in Phase 2: a GL account (konto) suggestion **[A]** confirmed by the bookkeeper **[H]**.
3. **Close the period.** This locks it. **[H]**

## E. Owner insights (Phase 2, [E15](epics/E15-pos-analytics-digest.md))
1. POS data is imported nightly or weekly (vendor exports, mapped once with `map_columns` **[A]** and confirmed **[H]**).
2. Computed by code **[D]**:
   - stock vs deliveries;
   - demand trends;
   - supplier price rises;
   - margins per product;
   - profit-and-loss run-rate;
   - lot expiry;
   - promotion candidates;
   - reorder suggestions.
3. Analyst agents and a digest agent write a weekly Serbian digest with 3–5 priorities **[A]**. Every figure passes the source guards, and every number is labelled fact, forecast or recommendation.
4. The owner reads it, clicks through to the sources, and acts. **[H]**

## Per-role journeys (a normal week)

**Bookkeeper, Monday morning**
1. Open the inbox: 14 cases across 9 companies need action, 2 with SEF deadlines tomorrow.
2. Bulk-accept 9 ready invoices in SEF.
3. Open 3 held cases. One is Coca-Cola invoiced at 79,00 vs the agreed 72,00 (the same pattern the prototype found). Edit the drafted claim, send it, and reject in SEF with the prefilled reason.
4. One case is waiting for a receipt. Nudge the café through the app.
5. Create Friday's payment batch for two companies and export a bank file for one and IPS QR codes for the other.

**Café owner, Tuesday**
1. A push notification arrives: "Approval needed: Zrno Plus, 89.024,00 RSD, all checks passed."
2. Open it, see the evidence, approve. Ten seconds.
3. On Monday they also received a weekly digest: espresso beans up 42 %, espresso margin down from 88,75 % to 84,42 %; Karamel latte demand down 82 %; two products will expire unsold by the 31st.

**Barista, Wednesday 08:10**
1. The milk delivery arrives. Open the app, photograph the note, check the pre-filled lines.
2. Change the oat drink from 12 to 0, because it expired on arrival, and add a note.
3. Confirm. 40 seconds.
