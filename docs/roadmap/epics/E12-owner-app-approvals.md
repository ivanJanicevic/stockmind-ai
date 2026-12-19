# E12 — Owner app & approvals (PWA)

**Phase:** 1 (MVP for pilot agencies) · **Depends on:** E04, E10, E11 · **Owner:** Dev C (web/auth/ops)

## Goal
Give the café owner (the agency's client) a simple mobile web app, installable as a PWA. In it the owner can see what needs a decision, approve or reject invoices above their approval limit with full evidence, and get notified. Café staff use the same app, with a receiver role that only shows the receiving flow.

## Why now
In the prototype, approval is a CLI flag (`--approve`) or a click on a localhost dashboard. The approver is recorded only as the string "dashboard at <time>". Agencies won't let invoices above a limit go to payment without the client's sign-off, and they need proof of who approved what. Without this epic the bookkeeper chases owners on the phone, and the "agents never decide alone" rule has no real human identity behind it. See [../invariants.md](../invariants.md).

## Exit criteria
- An owner invited by the agency can log in on a phone, see pending approvals across their companies and approve or reject each with a comment.
- Approving a `held` case is impossible from the UI and from the API. A test proves it.
- Every approval and rejection is an append-only `approval` row and an `audit_log` entry with user, time, IP and comment.
- Owners get an email (and web push if enabled) when an approval is waiting, plus one daily reminder digest while anything is pending.
- Café staff (receiver role) open the same PWA and land directly in the receiving flow from [E09](E09-receiving-capture.md).
- The PWA works on a mid-range Android phone on 3G: first load under 5 s, approval action under 1 s.

## Tasks
| ID | Task | Size | Depends on |
|---|---|---|---|
| E12-T1 | Owner home screen | M | E11-T1, E10-T1 |
| E12-T2 | Approval card with evidence and step-up | M | E04-T4, E12-T1 |
| E12-T3 | Notifications (email, web push, daily digest) | M | E12-T1, E05-T1 |
| E12-T4 | Staff receiving entry point | S | E09-T3, E04-T2 |
| E12-T5 | Plain-language hold explanations for owners | S | E10-T5, E12-T1 |

### E12-T1 — Owner home screen
**Goal:** One screen that answers "what do I need to do, and what is my agency doing with my money?"

**Why:** Owners are not accountants. If the first screen is an invoice table, they won't come back.

**Scope:**
- Three blocks, top to bottom:
  1. **Waiting for you:** approvals pending, sorted by due date. Each shows supplier, amount, due date and one-line reason.
  2. **Held by your bookkeeper:** held invoices, each with a plain-language status ("Supplier charged 79,00 instead of the agreed 72,00 for Coca-Cola, claim sent on 3 Dec").
  3. **Upcoming payments:** ready or approved invoices in the next payment batch, with a total.
- Company switcher if the owner has more than one company or location.
- Empty state: "Nothing needs you today."
- Serbian Latin by default, English as a toggle (shared i18n from E11-T1).
- PWA manifest, service worker, install prompt, offline shell. Data needs a connection; show a "you're offline" banner.

**Reuse / change:**
- `decide()` states from `src/ap.ts` (`held | needs_approval | approved | ready`) are the source of each block, read through the API, never recomputed in the browser.
- `rsd()` formatting and the `sr-RS` locale used in `src/dashboard.ts` and `src/report.ts`.
- The dashboard's invoice cards in `src/dashboard.ts` are a design reference only; the code is not reused (it's an inline template).

**Acceptance criteria:**
- An owner with 2 companies sees only those 2 companies' cases. The tenant-isolation test from E03-T2 covers the owner endpoints.
- Counts on the home screen equal the counts in the bookkeeper inbox (E11-T2) for the same company.
- Lighthouse PWA check passes. Installable on Android Chrome and iOS Safari.
- No figure appears without a way to open its source (tap → evidence, see T2).

**Dependencies:** E11-T1 (app shell, i18n), E10-T1 (case states in the database).

**Size:** M

**Risks / open questions:** Will owners install a PWA, or should we rely on email links that open the approval card directly? Support both, and measure in the pilot ([E14](E14-pilot-program.md)).

### E12-T2 — Approval card with evidence and step-up
**Goal:** The owner can make an informed approve/reject decision on one screen in under 30 seconds.

**Why:** An approval without evidence is a rubber stamp. The agency needs to show that the owner saw the facts.

**Scope:**
- Card content:
  - supplier, invoice number, amount, due date;
  - why approval is needed ("above your limit of 50.000 RSD");
  - which checks passed (collapsed list with ✓);
  - invoice lines vs received lines vs agreed price;
  - a link to the original document (signed URL from E03-T3).
- Actions: **Approve**, **Reject** (comment required), **Ask bookkeeper** (comment goes to the case thread).
- Step-up for large amounts: above a per-company threshold (default 2× the approval limit), re-confirm with a magic link or PIN before the approval is recorded.
- Approval is recorded through the API, which re-runs `decide()` server-side. The client never sets case state.
- If the case changed since the card was opened (new version, new check result), the approval is refused with "this invoice changed, please review again".

**Reuse / change:**
- `approveInvoice` in `src/index.ts`: port its rules, then delete it. The rules are: refuse held, refuse under-limit ("no approval needed"), otherwise record. Its in-memory `approved` Set becomes the `approval` table from E04-T4.
- `decide()` in `src/ap.ts` keeps the rule that an approval can never release a `held` case.
- `src/dashboard.ts` review modal (invoice vs delivery-note side by side) as UX reference.

**Acceptance criteria:**
- API test: POST approval on a `held` case → 409, nothing written.
- API test: POST approval with a stale case version → 409.
- API test: approval above the step-up threshold without a fresh step-up → 401/403.
- Every approval row has `user_id`, `case_id`, `case_version`, `decision`, `comment`, `ip`, `created_at`, and the table has no UPDATE/DELETE grant.
- The approval appears in the case history in the bookkeeper's view (E11-T3) within 2 s.

**Dependencies:** E04-T4 (approvals with identity), E12-T1.

**Size:** M

**Risks / open questions:**
- Do agencies want approval for every invoice for some clients ("always approve" policy)? The policy from E10-T4 supports it; check in the pilot.
- Is PIN step-up enough, or do agencies expect stronger confirmation? Ask pilot agencies.

### E12-T3 — Notifications (email, web push, daily digest)
**Goal:** Owners and bookkeepers learn about pending work without opening the app.

**Why:** Approvals that sit unseen cause late payments and SEF deadline misses.

**Scope:**
- Events that notify:
  - approval requested (owner);
  - approval given or rejected (bookkeeper);
  - claim sent (owner, informational);
  - SEF deadline in 48 h with no action (bookkeeper; from E08-T4);
  - payment batch ready (owner, if the IPS QR flow is used, see E13-T4).
- Channels: email (transactional provider in the EU, e.g. SES eu-central-1) and web push (VAPID). Viber Business messages are a later option (**verify** Viber Business pricing and Serbian providers).
- Daily digest at 08:00 local time if anything is pending. No digest if nothing is pending.
- Per-user preferences: channel on/off per event type. Approval requests can't be fully switched off; at least one channel stays on.
- Emails contain no amounts or supplier names in the subject line (privacy on shared screens), only "1 invoice waits for your approval". The body links to the approval card.
- Notifications are sent from a pg-boss job (E03-T4), idempotent per event, so a retry never sends twice.

**Reuse / change:** New code in `apps/worker` (notification jobs) and `apps/api` (preferences, push subscription). Nothing in the prototype sends notifications.

**Acceptance criteria:**
- Killing the worker mid-send and restarting sends exactly one email per event (idempotency key test).
- An unsubscribed channel is never used; the approval-request channel can't be emptied (API validation test).
- The digest is not sent when the user has nothing pending.
- Bounce and complaint handling: a hard bounce disables email for that user and shows a banner in the app.

**Dependencies:** E12-T1, E05-T1 (environments), E03-T4 (jobs).

**Size:** M

**Risks / open questions:** Web push on iOS only works for installed PWAs; email is the reliable baseline.

**Seams left open (2026-12-19):** the first cut covers approval requests (email, once per case version per approver) and the daily approvals digest, with per-user preferences (`notification_preference`) and the web-push subscription (`push_subscription`, `public/sw.js`). Not built, each behind a seam in `apps/worker/src/notify/seams.ts`:
- **Production email provider:** only SMTP exists (`packages/integrations/src/mailer.ts`, Mailpit in dev), because [ADR 001](../decisions/001-hosting.md) is still proposed. The provider is another `Mailer`; bounce and complaint handling needs its webhooks.
- **Web-push sending:** needs a VAPID / encryption library (e.g. `web-push`); implement `PushSender` and pass it to `configureNotifications`. Until then no push job is sent.
- **Viber / SMS:** [OQ-39](../open-questions.md) is open.
- The other events (approval given or rejected, claim sent, SEF deadline, payment batch ready) are not wired yet.

### E12-T4 — Staff receiving entry point
**Goal:** Café staff open the same PWA and see only "Receive a delivery".

**Why:** Staff are the source of our receiving record (the receipt). One app for owner and staff keeps things simple for the agency to roll out.

**Scope:**
- Receiver role (E04-T2) lands on the receiving flow from E09-T3: photo → pre-filled lines → confirm.
- A list of "deliveries confirmed today" at the location, so staff can check their own work.
- No access to amounts, invoices or approvals.
- Location picker if the staff member works at more than one location.

**Reuse / change:** The UI from E09-T3. This task is routing, role gating and the home screen for the role.

**Acceptance criteria:**
- A receiver token calling any invoice, approval or payment endpoint gets 403 (authorization test).
- A receiver sees only their locations' receipts.

**Dependencies:** E09-T3, E04-T2.

**Size:** S

**Risks / open questions:** Shared café phones/tablets: allow a long-lived "location device" login with a PIN per staff member? Decide after the pilot's first two weeks.

### E12-T5 — Plain-language hold explanations for owners
**Goal:** Each held invoice has a short Serbian explanation the owner understands, with every figure sourced.

**Why:** Check names like `quantity ZP-ESP-1000` mean nothing to an owner. The prototype already has the idea of explaining reading errors in plain words.

**Scope:**
- Use the `explain_hold` agent task from E10-T5: input is the failed checks with their sources; output is 1–3 sentences in Serbian.
- Output goes through `unsourcedFigures()`. If it fails, show a deterministic template ("Invoiced quantity 22, delivered 20") instead of the agent text.
- Cache per case version; never regenerate on page view.

**Reuse / change:** `unsourcedFigures()` in `src/parsing.ts`; the check `detail` strings produced by `matchInvoice` in `src/ap.ts` are the fallback template.

**Acceptance criteria:**
- An explanation containing a number that is not in the failed checks is never shown (unit test with a crafted agent output).
- At most one agent call per case version (idempotency key `explain_hold:case:version`).

**Dependencies:** E10-T5, E12-T1.

**Size:** S

**Risks / open questions:** None major. Measure in the pilot whether owners read these at all.

Related: [../client-flow.md](../client-flow.md) (section C.7, owner approval), [../architecture.md](../architecture.md), [../open-questions.md](../open-questions.md).
