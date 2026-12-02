# E09 — Receiving capture (delivery notes from phone photos)

**Phase:** 1 (MVP for pilot agencies) · **Depends on:** E02, E03, E04, E06-T3 · **Owner:** dev B (OCR, extraction), dev C (PWA)

## Goal
When goods arrive, café staff photograph the delivery note, check a pre-filled list and confirm what actually arrived in under a minute. The confirmed receipt (prijemnica) is our immutable record of delivery and the second leg of the three-way match.

## Why now
Without a record of what arrived, the product is only an invoice-vs-price-list check. Quantity shortfalls and expired goods (four of the five holds in the demo) are invisible. In production the paper note is not enough: it is the supplier's document. Our record is what our staff confirmed. See [invariants.md](../invariants.md) ("the delivery note is never replaced") and [client-flow.md](../client-flow.md) section C.2.

## Exit criteria
- An OCR approach is chosen on real pilot photos and recorded in [005-ocr-vendor](../decisions/005-ocr-vendor.md).
- Photos become a text layer with line positions, and the existing `verifyNote` runs on it unchanged.
- Staff can confirm a 10-line delivery in under 60 seconds on a mid-range Android phone, including with poor connectivity.
- A confirmed receipt cannot be edited; changes go through an audited adjustment by a different authorised user.
- A delivery without a photo can still be recorded, flagged as such.

## Tasks
| ID | Task | Size | Depends on |
|---|---|---|---|
| E09-T1 | OCR vendor bake-off (spike) | M | E06-T3, E14-T2 |
| E09-T2 | OCR text layer with positions | M | T1, E03-T3 |
| E09-T3 | Receipt model and staff confirmation flow | L | T2, E04-T2, E02-T1 |
| E09-T4 | Receipt without a photo | S | T3 |
| E09-T5 | E-otpremnica readiness (design only) | S | E08-T1 |

### E09-T1 — OCR vendor bake-off (spike)
**Goal:** pick how we turn delivery-note photos into text, based on measured accuracy, cost and data terms.

**Why:** this is the riskiest technical step in the product; café notes are thermal paper, crumpled, sometimes handwritten, in Latin or Cyrillic.

**Scope:**
- Collect about 200 real photos from pilot cafés with consent (E14-T2), plus the 7 synthetic notes in `data/otpremnice/`.
- Hand-label ground truth for 50 of them (lines, quantities, codes, expiry dates).
- Candidates: one or two cloud document-OCR services and one vision-LLM transcription approach (**verify**: Serbian Latin and Cyrillic support of each candidate; some major OCR APIs do not support Serbian).
- Measure: character accuracy on quantities/codes/dates, line-segmentation accuracy, cost per page, latency, EU processing and no-training terms (must be on the approved provider list from E06-T3).
- Write the ADR with a recommendation and a fallback.

**Reuse / change:** none; evaluation scripts go into the eval harness (E02-T5).

**Acceptance criteria:**
- ADR 005 written with a results table.
- The chosen option reaches ≥ 98 % accuracy on quantities and dates on the labelled set, or the ADR states the gap and the UI mitigation.

**Dependencies:** E06-T3, E14-T2.

**Size:** M

**Risks / open questions:** if no option is good enough on thermal paper, the flow shifts to "pre-fill from the invoice lines, staff tick or correct" (E09-T4 becomes the main path).

### E09-T2 — OCR text layer with positions
**Goal:** normalise OCR output into `document_text` lines (page, line number, bounding box) so existing verification code works.

**Why:** `verifyNote` requires every quote to be a whole printed line and every value a printed token; giving it the same line-based text as `data/text/*.txt` lets us reuse it and keep the "every number has a source" rule for photos.

**Scope:**
- Store the original photo(s) immutably; multi-photo notes become one document with pages.
- Line building: merge words on the same baseline into one line (same idea as `toLines` in `src/pdf.ts`).
- Keep bounding boxes so the UI can highlight the cited line on the photo.
- Normalise Cyrillic/Latin, dashes and quotes with `squash` / `compact` before verification.
- Image preprocessing (rotate, deskew, contrast) if the ADR shows it helps.

**Reuse / change:** `src/parsing.ts` `squash`, `compact`, `quoteInSource`; `src/documents.ts` `numbersIn`, `isWholeLine`; `src/pdf.ts` `toLines` as reference.

**Acceptance criteria:**
- `verifyNote` passes unchanged on OCR output of the 7 synthetic notes printed and photographed.
- Every line has page + bbox; the UI can draw it (contract test on the data shape).

**Dependencies:** E09-T1, E03-T3.

**Size:** M

**Risks / open questions:** Cyrillic tax labels and Latin product names on the same note; test mixed-script normalisation explicitly.

### E09-T3 — Receipt model and staff confirmation flow
**Goal:** a mobile PWA flow: photo → pre-filled lines → confirm → immutable receipt.

**Why:** this is the single most important human step in the product (about 30 seconds per delivery). If staff skip it, the three-way match falls back to two-way (see [risks.md](../risks.md)).

**Scope:**
- Data: `receipt` (location, supplier, delivery-note number, delivery date, status `draft | confirmed`, `confirmed_by`, `confirmed_at`) and `receipt_line` (item, supplier code, quantity, unit, expiry date, lot, source per field: `ocr` or `user`).
- Pre-fill: `extract_note` agent (existing Receiving Clerk prompt and `NOTE_SCHEMA`) on the text layer → `verifyNote` → lines whose quote fails verification are shown empty with the photo region highlighted, never pre-filled with unverified values.
- Screen: one row per line with the quantity and expiry; "all as on note" button; edit a quantity when something is short; required expiry for items with `tracks_expiry`.
- Offline: photos and confirmations queue locally and upload when online.
- After confirmation: immutable. A `receipt_adjustment` (different authorised user, reason required) is the only change path; the case shows "adjusted after invoice".
- Supplier identification: from the OCR'd PIB, else staff picks from the location's supplier list.

**Reuse / change:** `src/agents.ts` `RECEIVING_CLERK` prompt and `NOTE_SCHEMA` (moved to an `extract_note` task, E02-T1); `src/documents.ts` `parseNote`, `verifyNote`, `NoteDoc`; `src/planning.ts` `buildLots` later reads confirmed receipt lines instead of verified note readings.

**Acceptance criteria:**
- 10-line note confirmed in < 60 s on a mid-range Android phone (pilot usability test).
- Every user-edited field carries a `user` source with user and time.
- An API call that edits a confirmed receipt is rejected (test); adjustments are audited.
- A receipt confirmed offline syncs correctly when the phone reconnects, without duplicates.

**Dependencies:** E09-T2, E04-T2, E02-T1.

**Size:** L

**Risks / open questions:** staff adoption is the top product risk; keep the screen to one tap in the common case and measure confirmation rate per location (target > 80 %).

### E09-T4 — Receipt without a photo
**Goal:** record a delivery when there is no note or no photo.

**Why:** suppliers forget notes, phones die; the case must not stay stuck forever.

**Scope:**
- Manual receipt pre-filled from the invoice lines once the invoice is in, with an explicit "received as invoiced" tap and a reason ("no note delivered", "photo lost").
- Receipt flagged `no_photo`; policy decides whether such cases need owner approval.
- Bookkeeper can request confirmation from the location (notification to receivers).

**Reuse / change:** receipt model from T3.

**Acceptance criteria:**
- A no-photo receipt is visibly flagged on the case and in the month-end checklist.
- Policy "owner approval for no-photo receipts" moves the case to `needs_approval` (test).

**Dependencies:** E09-T3.

**Size:** S

**Risks / open questions:** "received as invoiced" can become a habit that defeats the check; report its share per location to the agency.

### E09-T5 — E-otpremnica readiness (design only)
**Goal:** a short design for using SEF electronic delivery notes when suppliers send them.

**Why:** if e-otpremnica becomes common, it can pre-fill receipts with structured data instead of OCR.

**Scope:**
- Find out whether and when electronic delivery notes become mandatory for which sectors, and the format (**verify**: legal timeline, UBL DespatchAdvice or other format, API access).
- Design: an e-otpremnica is another pre-fill source for the receipt. It never replaces staff confirmation; quantities still come from what staff confirm.

**Reuse / change:** SEF client from E08-T1.

**Acceptance criteria:**
- One-page design added to [serbia-integrations.md](../serbia-integrations.md) with the open items in [open-questions.md](../open-questions.md).

**Dependencies:** E08-T1.

**Size:** S

**Risks / open questions:** none for MVP; this is to avoid painting ourselves into a corner.
