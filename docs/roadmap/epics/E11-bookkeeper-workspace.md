# E11 — Bookkeeper workspace (web)

**Phase:** 1 (MVP for pilot agencies) · **Depends on:** E04, E07, E08, E10 · **Owner:** dev C

## Goal
A bookkeeper opens one screen in the morning and sees, across all assigned client companies, what needs action today, sorted by SEF deadline, due date and money at stake, and can resolve each case with the evidence side by side.

## Why now
Agencies buy time saved across 20–50 clients. The prototype dashboard (`src/dashboard.ts`) shows one café's single run, runs on localhost with no login, and polls the whole state every 500 ms. It is a good demo of the evidence view but can't be the product. See [client-flow.md](../client-flow.md) sections C and D.

## Exit criteria
- Serbian-first web app with login, company switcher and role-aware navigation.
- Cross-company inbox with queues, sorting, filters and bulk actions, paginated on the server.
- Case detail shows invoice | receipt | agreed price with every figure linked to its source (XML element, document line or photo region).
- Master-data screens for suppliers, accounts, price lists, item mapping, recurring expenses and policy.
- Month-end checklist and period lock.
- Pilot bookkeepers handle a normal invoice in under 1 minute of active time (E14-T3).

## Tasks
| ID | Task | Size | Depends on |
|---|---|---|---|
| E11-T1 | App shell, i18n and design system | M | E04-T1 |
| E11-T2 | Cross-company inbox | L | E10-T1, T1 |
| E11-T3 | Case detail with evidence | L | T2, E08-T5, E10-T5 |
| E11-T4 | Master data screens | M | E07, T1 |
| E11-T5 | Month-end checklist and period lock | M | E10-T3, T2 |

### E11-T1 — App shell, i18n and design system
**Goal:** the SPA frame every other screen lives in.

**Why:** consistent UI and Serbian language from day one; agencies won't accept an English-only tool.

**Scope:**
- React + Vite SPA (`apps/web`), routing, auth session handling (E04-T1), role-aware menus (agency admin, bookkeeper, owner, receiver).
- i18n: Serbian Latin first, English second; Cyrillic UI later. All strings in message files; no hard-coded text.
- Formatting with `sr-RS` for numbers, dates and RSD.
- Company switcher (bookkeeper sees only assigned companies; admin sees all).
- Design system: tables, status chips for case states, evidence panel, source tooltip, empty states.
- Accessibility basics (keyboard navigation for the inbox, contrast).

**Reuse / change:** visual ideas and status colours from `src/dashboard.ts` (case cards, citation tooltips); `rsd()` formatting helper. Fonts self-hosted (the prototype loads Google Fonts from a CDN).

**Acceptance criteria:**
- A lint check fails on hard-coded user-visible strings.
- Switching company never shows data from another company (E2E test with two tenants).

**Dependencies:** E04-T1.

**Size:** M

**Risks / open questions:** owner and staff screens (E12) share this shell as a PWA; keep the bundle small for phones.

### E11-T2 — Cross-company inbox
**Goal:** one prioritised work list across all assigned companies.

**Why:** this is the screen bookkeepers will live in.

**Scope:**
- Queues: needs action (all), held, awaiting receipt, awaiting pairing, needs manual reading, awaiting approval, ready to accept in SEF, payment due.
- Default sort: SEF deadline → due date → amount at stake; columns: company, supplier, invoice no., amount, state, failed checks summary, deadline.
- Filters: company, supplier, state, date range, amount; saved views.
- Bulk actions: accept in SEF (ready cases), request receipt confirmation from location, add to payment batch.
- Server-side pagination and counts; SSE only for queue counters. No full-state polling (replaces the prototype's 500 ms `GET /state`).
- Agency admin view: per-company counts and per-bookkeeper load.

**Reuse / change:** prototype `snapshot()` concepts in `src/index.ts`; case states from E10.

**Acceptance criteria:**
- Inbox loads in < 1 s for 50 companies × 200 open cases (staging load test).
- Bulk accept shows the exact list before confirming and records one `sef_action` per case.
- A bookkeeper never sees cases of unassigned companies (authorization test).

**Dependencies:** E10-T1, E11-T1, E08-T4.

**Size:** L

**Risks / open questions:** what bookkeepers consider "done for today"; validate queue definitions in the first pilot week.

### E11-T3 — Case detail with evidence
**Goal:** everything needed to decide one case on one screen.

**Why:** trust comes from seeing the source of every number; this is the prototype's strongest demo feature.

**Scope:**
- Three columns: invoice lines | receipt lines | agreed price lines, aligned by supplier code, with differences highlighted.
- Check list: each check with result, plain-Serbian detail, amount at stake and a source link that opens the XML element, PDF line or photo region (bbox).
- Version history (corrections) with checks per version.
- Claim editor (draft from E10-T5), copy/mailto, "mark sent".
- Actions by role: accept/reject in SEF, request owner approval, confirm pairing, enter manual reading, confirm a pending bank account, close with reason.
- Audit timeline: every event and who did it.

**Reuse / change:** prototype case modal and `sourceLine` / `sourceTexts` in `src/dashboard.ts` / `src/index.ts`; `Check.detail` text; `Revision` history.

**Acceptance criteria:**
- Every figure in the check list has a working source link (E2E test on the synthetic cases).
- Buttons for actions the user's role cannot do are not shown, and the API rejects them anyway.
- The faktura-07 correction scenario is fully understandable from the history panel (pilot usability check).

**Dependencies:** E11-T2, E08-T5, E10-T5, E09-T2.

**Size:** L

**Risks / open questions:** PDF/photo viewer with highlights on mobile; desktop-first for bookkeepers is fine for MVP.

### E11-T4 — Master data screens
**Goal:** UI for everything E07 creates.

**Why:** bookkeepers must be able to fix reference data themselves; otherwise every false hold becomes a support ticket.

**Scope:**
- Suppliers (list, detail, merge, archive) and bank accounts with the confirm flow and history.
- Price lists: import wizard (column mapping), grid editing, validity dates, source document link.
- Item mapping: unmapped supplier items queue with agent proposals and bulk confirm.
- Recurring expenses and two-way suppliers.
- Company policy editor (limit, approvers, tolerances) with change history.
- Onboarding checklist per company (from E07-T1).

**Reuse / change:** none from the prototype.

**Acceptance criteria:**
- Editing a price line triggers re-match of affected open cases (visible in the inbox within a minute).
- Every change is in the audit log with before/after values.

**Dependencies:** E07-T1…T6, E11-T1.

**Size:** M

**Risks / open questions:** scope creep into a full ERP item master; keep to what the match needs.

### E11-T5 — Month-end checklist and period lock
**Goal:** a per-company period view that tells the bookkeeper whether the month can be closed.

**Why:** month-end is when bookkeepers hand over to accounting; open items there are where money leaks.

**Scope:**
- Blockers: SEF invoices with no action, open holds, receipts with no invoice and invoices with no receipt (rebuilt `missingDocuments`), no-photo receipts, unpaid due invoices.
- Export trigger for the accounting package (E13-T5).
- Lock period: no new pairings/approvals for documents dated in a locked period without an admin unlock (audited).

**Reuse / change:** `src/ap.ts` `missingDocuments` logic (rebuilt in E10-T3); `src/report.ts` section 1 ideas for the summary.

**Acceptance criteria:**
- The three demo register invoices with no document appear as blockers for the synthetic company.
- Locking is reversible only by an agency admin, with a reason in the audit log.

**Dependencies:** E10-T3, E11-T2.

**Size:** M

**Risks / open questions:** agencies' month-end timing differs (VAT deadlines); confirm with pilots which blockers are hard vs soft.
