# E14 — Pilot program

**Phase:** 1 (starts in week 1, runs through all of Phase 1) · **Depends on:** E06 (DPA signed before any real data) · **Owner:** Founder

## Goal
Put the product in front of 3 real bookkeeping agencies with 15–30 client companies. Collect the real data samples the integrations need, and prove with numbers that the product saves time and catches money before we charge for it.

## Why now
Three integration tasks can't be built from guesses: SEF UBL parsing (E08-T3), the OCR choice (E09-T1) and bank formats (E13-T3). They need real files from real clients. Recruiting and contracts take weeks, so this has to start on day one, in parallel with Phase 0 engineering.

## Exit criteria
- 3 agencies signed (LOI + pilot terms + DPA), 15–30 client companies onboarded.
- The data-collection checklist below is complete, with consent recorded.
- 2 weeks of shadow mode and at least 4 weeks of live use per agency.
- Metrics measured against the targets below, with a written go/no-go decision for paid launch.

## Tasks
| ID | Task | Size | Depends on |
|---|---|---|---|
| E14-T1 | Recruit pilot agencies | S | E06-T2 |
| E14-T2 | Data collection with consent | S | E14-T1 |
| E14-T3 | Success metrics and shadow mode | S | E14-T1, E10-T1 |
| E14-T4 | Weekly feedback loop | S (ongoing) | E14-T1 |
| E14-T5 | Go/no-go for paid launch | S | E14-T3 |

### E14-T1 — Recruit pilot agencies
**Goal:** 3 agencies, each bringing 5–10 client companies that are cafés, bakeries or small shops with regular supplier deliveries.

**Why:** Agencies are our first customer (see [../client-flow.md](../client-flow.md)). We need their workflow, data and willingness to pay, not just a demo reaction.

**Scope:**
- Target list: 15–20 agencies from our network, the hackathon contacts and local accounting associations. Aim for different sizes: 1 solo bookkeeper, 1 agency with 3–5 staff, 1 larger one.
- Pitch: the live replay demo, the hold examples from the README (real money caught), and a free 3-month pilot.
- Pilot terms: free for 3 months; then a discount for 12 months if they convert; they give feedback weekly and allow use of anonymised data for evals.
- Paperwork: LOI, pilot agreement, DPA (from E06-T2), list of client companies with each client's consent to the agency sharing data with us.

**Reuse / change:** n/a (non-code). Deliverables: target list, pitch deck (reuse `docs/presentation.html`), signed pilot agreements and DPAs, client consent forms.

**Acceptance criteria:**
- 3 signed agreements with DPAs before any real client data enters our system.
- At least 15 client companies listed, each with consent recorded.

**Dependencies:** E06-T2 (DPA and terms).

**Size:** S

**Risks / open questions:** Agencies may need their clients' consent to give us SEF access; the legal chain (client → agency → us) is in E06-T1 (**verify** the consent chain with a lawyer).

### E14-T2 — Data collection with consent
**Goal:** Collect the real samples that block integration work.

**Why:** These samples are the input to E08-T3 (UBL parser), E09-T1 (OCR bake-off), E13-T3 (bank formats), E13-T5 (accounting export) and E15-T1 (POS import).

**Scope — data-collection checklist:**

| # | Item | Target amount | Blocks | Collected from |
|---|---|---|---|---|
| 1 | SEF purchase invoice XML (UBL), incl. credit notes, debit notes, advance invoices | ≥ 200 invoices from ≥ 20 suppliers | E08-T3 | Agency (SEF export) |
| 2 | Same invoices as PDF (as rendered by SEF) | the same 200 | E08-T3, E11-T3 | Agency |
| 3 | Delivery note photos taken by café staff on their own phones (various lighting, crumpled, thermal paper, handwritten corrections) | ≥ 200 photos, ≥ 10 suppliers | E09-T1 | Cafés |
| 4 | Matching delivery note + invoice pairs (to build ground truth) | ≥ 50 pairs | E09-T1, E10 evals | Cafés + agency |
| 5 | Non-SEF invoices (utilities, foreign suppliers, non-VAT suppliers) | ≥ 30 PDFs/scans | E10 | Agency |
| 6 | Supplier price lists (PDF, Excel, email text) | ≥ 15 | E07-T3, E07-T6 | Cafés |
| 7 | Bank e-banking import samples and specs, one per bank used by pilot clients | 2–3 banks | E13-T3 | Agency / bank |
| 8 | Accounting software import format or sample files | 1–2 packages | E13-T5 | Agency |
| 9 | POS exports (ESIR receipt journal), 1 month per café | ≥ 5 cafés, ≥ 2 POS vendors | E15-T1 | Cafés / POS vendor |
| 10 | Recipes / normativi if they exist | any | E15-T2 | Cafés |
| 11 | Current process timings (how long the bookkeeper spends per invoice today) | 1 week log per agency | E14-T3 baseline | Agency |

- Storage: a separate encrypted bucket, access limited to named people, every access logged. Anonymise personal data (sole-trader names, staff names) before using samples in evals or tests.
- Track each item's status in a shared sheet: requested, received, anonymised, in eval set.

**Reuse / change:** n/a (non-code). Deliverables: the filled checklist, the anonymised sample store, consent records.

**Acceptance criteria:**
- Items 1, 3, 4 and 7 are complete by the end of Phase 0 week 6 (they block the critical path).
- Every sample has a recorded consent and a source agency/company.

**Dependencies:** E14-T1.

**Size:** S (calendar time is long, effort is small)

**Risks / open questions:** Cafés may not want to photograph notes during busy delivery times. Collect from the "slow" morning deliveries first.

### E14-T3 — Success metrics and shadow mode
**Goal:** Know objectively whether the product works and is worth paying for.

**Why:** "They liked it" doesn't justify a launch. Numbers also feed sales material.

**Scope:**
- **Shadow mode (first 2 weeks per agency):** the system checks every invoice, but the bookkeeper works as before. At the end, a comparison report: what we would have held and why, versus what the bookkeeper did.
- **Metrics and targets:**

| Metric | How measured | Target |
|---|---|---|
| Bookkeeper minutes per invoice | Baseline log (T2 item 11) vs in-app time tracking | −50 % |
| Holds with real money at stake | Held cases confirmed as real problems by the bookkeeper | ≥ 1 real issue per company per month |
| Money at stake caught | Sum of impact on confirmed holds | report total RSD per month |
| False-hold rate | Holds the bookkeeper overrides as "not a problem" / all holds | < 10 % |
| Receipt confirmation rate | Deliveries with a confirmed receipt / invoices that need one | > 80 % |
| Time from delivery to confirmed receipt | receipt.confirmed_at − delivery time | median < 2 h |
| Extraction accuracy (photos) | Fields corrected by staff / fields extracted | ≥ 95 % fields correct |
| SEF deadline misses | Invoices passing the SEF deadline with no action | 0 |
| Owner approval latency | approval.created_at − requested_at | median < 24 h |
| AI cost per company per month | `agent_call.cost_micros` sum | < 5 % of target price |
| Weekly active bookkeepers | logged in ≥ 3 days a week | 100 % of pilot bookkeepers |

- A pilot dashboard (simple SQL views + a page in the admin console) showing these per agency.

**Reuse / change:** Uses `agent_call`, `approval`, `receipt`, `check_result` tables (E02, E03, E04). The comparison report reuses `buildReport` ideas from `src/report.ts`.

**Acceptance criteria:**
- Every metric is computable from the database without manual spreadsheets (except the baseline).
- Shadow-mode report delivered to each agency at the end of week 2.

**Dependencies:** E14-T1, E10-T1.

**Size:** S

**Risks / open questions:** The baseline depends on agencies logging their time honestly for a week. Offer to sit with them for a day instead.

### E14-T4 — Weekly feedback loop
**Goal:** Turn pilot use into product decisions and better evals every week.

**Why:** The pilot is only useful if we learn faster than the agencies lose patience.

**Scope:**
- A 30-minute call with each agency weekly; a shared channel for urgent issues (response within 4 business hours).
- A triage board: bug / missing feature / wrong hold / wrong reading. Top 3 fixed per week.
- Every corrected extraction or overridden hold becomes an eval case (E02-T5) after anonymisation.
- A monthly short survey (NPS + "what would make you pay").

**Reuse / change:** n/a (non-code). Deliverables: call notes, triage board, eval-set growth log.

**Acceptance criteria:** At least 20 new eval cases per agency per month; every reported wrong hold is answered within a week.

**Dependencies:** E14-T1.

**Size:** S (ongoing)

**Risks / open questions:** Founder time. Block it in the calendar.

### E14-T5 — Go/no-go for paid launch
**Goal:** A written decision whether to launch paid, change the product, or stop.

**Why:** Prevents drifting into an endless free pilot.

**Scope:**
- Go if: at least 2 of 3 agencies commit to pay at the proposed price, the false-hold rate is < 10 %, the receipt confirmation rate is > 80 % (or the two-way fallback still delivers value, see [../risks.md](../risks.md)), and there are 0 SEF deadline misses.
- Otherwise: a list of what must change, and a new date.
- Price validated against E16-T1.

**Reuse / change:** n/a (non-code). Deliverable: a 2-page decision memo.

**Acceptance criteria:** The memo exists with each metric's actual value against target.

**Dependencies:** E14-T3.

**Size:** S

**Risks / open questions:** None.

Related: [../client-flow.md](../client-flow.md), [../risks.md](../risks.md), [../open-questions.md](../open-questions.md), [../invariants.md](../invariants.md).
