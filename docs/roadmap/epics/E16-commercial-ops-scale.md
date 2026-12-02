# E16 — Commercial operations, scale & regional readiness

**Phase:** 3 (scale & commercial) · **Depends on:** E14 (go decision), E05, E08, E13 · **Owner:** Founder (pricing), Dev C (billing/support/self-serve), Dev A (scale), Dev B (reconciliation/regional)

## Goal
Turn a working pilot into a business: a validated price, billing, support that doesn't depend on the founders' phones, self-serve onboarding for new agencies, automatic payment reconciliation, a system tested for 10× pilot load, and a design that lets us enter a neighbouring country without a rewrite.

## Why now
After the go decision (E14-T5), growth is limited by how many agencies we can onboard and support by hand. Billing and support tooling are needed before we take money. The scale and security work is needed before larger agencies trust us with all their clients.

## Exit criteria
- A published price list, and every paying agency invoiced monthly through SEF.
- A new agency can sign up, accept the DPA, connect its first client and process its first invoice without talking to us.
- Support: helpdesk in Serbian, admin console with audited impersonation, status page, runbooks for the top 10 incidents.
- Paid invoices are marked paid automatically from bank statements for supported banks.
- Load test passes at 50 agencies × 40 companies; external pen test done with no open high/critical findings.
- A country-pack interface exists and one neighbour country has a spike report.

## Tasks
| ID | Task | Size | Depends on |
|---|---|---|---|
| E16-T1 | Pricing and packaging | S | E14-T3 |
| E16-T2 | Billing (we invoice agencies via SEF) | M | E16-T1, E08-T1 |
| E16-T3 | Support tooling | M | E05-T2, E04-T2 |
| E16-T4 | Self-serve agency onboarding | M | E16-T2, E07-T1, E06-T2 |
| E16-T5 | Bank statement import and payment reconciliation | L | E13-T1 |
| E16-T6 | Scale hardening and pen test | M | E05 |
| E16-T7 | Regional readiness (country packs) | M | E01, E08, E13 |

### E16-T1 — Pricing and packaging
**Goal:** A price that agencies accept and that covers our costs, including AI usage.

**Why:** The pilot tells us what agencies will pay; we need to turn that into a simple price list.

**Scope:**
- Hypothesis to validate in the pilot: a price per active client company per month, paid by the agency, with tiers by documents per month. "Active" = at least one document processed that month.
- AI fair use: each tier includes an AI budget (from `ai_budget`, E02-T3). Above it, agent steps fall back to manual unless the agency buys more.
- Owner insights (E15) as an add-on per location, or included in a higher tier. Decide from pilot interest.
- Unit economics sheet: AI cost, OCR cost, hosting and support per company, versus price.
- Annual discount; pilot conversion discount from E14-T1.

**Reuse / change:** n/a (non-code). Deliverables: price list, unit economics sheet, terms of service pricing section.

**Acceptance criteria:**
- Gross margin per company ≥ 70 % at the expected usage from pilot data.
- At least 2 pilot agencies agree to the price in writing (feeds E14-T5).

**Dependencies:** E14-T3 (cost and usage data).

**Size:** S

**Risks / open questions:** Agencies may want to resell to their clients at their own markup. Keep the agency as the payer; let them decide.

### E16-T2 — Billing (we invoice agencies via SEF)
**Goal:** Invoice agencies monthly from usage counts in our database.

**Why:** As a Serbian company selling to Serbian businesses, we must issue our own e-invoices through SEF (**verify** our e-invoicing obligations for our legal entity and VAT status).

**Scope:**
- Monthly job: count active companies and documents per agency from the database; apply the price list; create an invoice draft.
- Founder reviews and confirms (human step, at least for the first months), then it is sent to SEF as a sales invoice.
- Agency billing page: current month usage, past invoices (PDF), payment status.
- Dunning: reminder after due date; after 30 days overdue, read-only mode (data stays accessible for export).
- Payment received: reconciled with our own bank statement (reuse T5 later).

**Reuse / change:** The SEF client from E08-T1 (sending sales invoices instead of receiving purchase invoices) (**verify** the SEF API for sending sales invoices). Money types from E01-T4. Model 97 reference from E01-T5 on our invoices, so agencies can pay with a correct reference.

**Acceptance criteria:**
- Usage counts are reproducible: re-running the count for a closed month gives the same result.
- A test invoice is accepted in the SEF demo environment.
- An overdue agency moves to read-only and can still export everything.

**Dependencies:** E16-T1, E08-T1.

**Size:** M

**Risks / open questions:** A third-party billing tool may be simpler for card payments later; for B2B bank transfers in Serbia, SEF invoices are the norm.

### E16-T3 — Support tooling
**Goal:** Solve agency problems quickly without founders digging in the database.

**Why:** Support load grows with every agency. Without tools, it eats development time.

**Scope:**
- Helpdesk with a Serbian knowledge base (onboarding, SEF key, receiving flow, payment export, common holds explained).
- In-app help: context links from each screen to the relevant article, and a "contact support" form that attaches the case/company id.
- Admin console: find tenant/company/case, view job history and failures, replay a failed job, see agent calls and costs.
- Impersonation: an admin can view the app as a user, only with a stated reason. It is read-only by default, every session is recorded in `audit_log`, and the agency can see that it happened.
- Status page (SEF connectivity, processing delays, AI provider issues).
- Runbooks for the top 10 incidents: SEF down, SEF key expired, OCR provider down, AI budget exhausted, queue backlog, failed export, wrong hold reported, data deletion request, lost access, suspected breach.

**Reuse / change:** Builds on E05-T2 (observability), E04-T2 (roles), E03-T4 (job admin view). No prototype code.

**Acceptance criteria:**
- An impersonation session is impossible without a reason and always appears in the agency's audit view (test).
- Replaying a failed job is idempotent (same result, no duplicate side effects).
- First response time < 4 business hours during the first 6 months (tracked in the helpdesk).

**Dependencies:** E05-T2, E04-T2.

**Size:** M

**Risks / open questions:** None major.

### E16-T4 — Self-serve agency onboarding
**Goal:** A new agency goes from signup to its first processed invoice alone.

**Why:** Sales calls and hand-holding don't scale beyond a few agencies a month.

**Scope:**
- Signup → email verification → MFA setup → accept ToS and DPA (click-through, stored version and timestamp) → company profile (agency PIB, MB).
- 30-day trial with a limited number of client companies.
- First-client wizard (reuses E07-T1 onboarding): add client by PIB, connect SEF, backfill, confirm suppliers, set the policy.
- Checklist on the home screen until the first invoice is processed; guided tour in Serbian.
- Trial end: convert to paid (billing from T2) or read-only.

**Reuse / change:** E07-T1 wizard, E04-T1/T3 auth and invitations, E06-T2 documents.

**Acceptance criteria:**
- A test user completes signup to first processed invoice in under 30 minutes on the SEF demo environment, without help (usability test with 3 people outside the team).
- The accepted DPA version is stored per agency and visible in the admin console.

**Dependencies:** E16-T2, E07-T1, E06-T2.

**Size:** M

**Risks / open questions:** SEF key generation is the hardest step for users; record a short video.

### E16-T5 — Bank statement import and payment reconciliation
**Goal:** Mark payment orders as paid automatically from bank statements.

**Why:** Manual "mark paid" is error-prone, and agencies already get statements for bookkeeping.

**Scope:**
- Statement import per bank (upload first, automated later) (**verify** statement export formats per bank, e.g. proprietary text/XML or ISO 20022 camt.053).
- Matching: payee account + amount + reference (poziv na broj) → payment order. Unique match → paid. Partial or ambiguous → the bookkeeper confirms.
- Unmatched outgoing payments are listed (payments made outside StockMind).
- The same import later supports our own billing reconciliation (T2).

**Reuse / change:** `payment_order` and `payment_batch` from E13-T1; validators from E01-T5.

**Acceptance criteria:**
- Golden tests per supported bank statement format.
- A payment with the right account, amount and reference is matched automatically; an amount mismatch is never auto-matched.
- Reconciliation never changes a case decision; it only sets the payment status.

**Dependencies:** E13-T1.

**Size:** L

**Risks / open questions:** Same format sprawl as E13-T3; start with the banks already supported there.

### E16-T6 — Scale hardening and pen test
**Goal:** Be confident the system handles 10× pilot load and is secure enough for larger agencies.

**Why:** A larger agency brings 50+ companies at once. A breach would end the business.

**Scope:**
- Load test: 50 agencies × 40 companies, ~20k documents a day, SEF sync every 15 min, nightly analytics for all locations. Measure queue lag, API p95, database load.
- Partitioning by month for large tables (`pos_receipt_line`, `agent_call`, `audit_log`).
- Read replica for analytics and reporting if needed.
- Per-tenant fairness in the queue: one agency's backfill must not delay another's daily invoices.
- External pen test by a third party; fix all high/critical findings before announcing general availability.
- Review of RLS policies and the tenant-isolation suite (E03-T2) as part of the pen test scope.

**Reuse / change:** Infrastructure from E05; queue framework from E03-T4.

**Acceptance criteria:**
- At target load: SEF sync lag < 30 min, API p95 < 500 ms, nightly analytics finish before 06:00 for all locations.
- A 6-month backfill for one agency doesn't increase other agencies' daily processing lag by more than 5 minutes.
- Pen test report with 0 open high/critical findings.

**Dependencies:** E05.

**Size:** M

**Risks / open questions:** SEF API rate limits may be the real bottleneck (**verify** SEF API rate limits).

### E16-T7 — Regional readiness (country packs)
**Goal:** Isolate everything Serbia-specific behind one interface so a neighbour country is a new pack, not a rewrite.

**Why:** Agencies and café chains in the region have the same problem; e-invoicing and fiscalisation are spreading across the region.

**Scope:**
- A `CountryPack` interface:
  - e-invoicing client (receive purchase invoices, accept/reject, parse to `InvoiceDoc`);
  - fiscal POS import mapping (receipt types, tax labels);
  - tax id and company id validation;
  - bank account validation, payment file exporters, QR payment;
  - VAT rates and rounding rules;
  - currency (money type with a currency code);
  - legal texts and language.
- Move the Serbian code into `packages/integrations/rs/` behind the interface.
- Spike one neighbour country: e-invoicing and fiscalisation status, APIs, bank formats, effort estimate (**verify** the current e-invoicing and fiscalisation rules in the chosen country at the time of the spike).

**Reuse / change:** The Serbian pieces from E01-T5 (validators), E08 (SEF), E13 (bank formats, IPS QR), E15-T1 (POS mapping).

**Acceptance criteria:**
- No Serbia-specific constant (PIB, RSD, payment code 221, Cyrillic tax labels) appears outside `packages/integrations/rs/` and seed data (grep check in CI).
- Spike report with effort estimate and a go/no-go recommendation.

**Dependencies:** E01, E08, E13.

**Size:** M

**Risks / open questions:** Don't over-abstract before a second country is real. Extract the interface from working Serbian code, and stop there.

Related: [../architecture.md](../architecture.md), [../serbia-integrations.md](../serbia-integrations.md), [../risks.md](../risks.md), [../open-questions.md](../open-questions.md), [../client-flow.md](../client-flow.md).
