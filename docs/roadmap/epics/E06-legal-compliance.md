# E06 — Legal, compliance and data protection

**Phase:** 0 (starts with Foundations; must be complete before the pilot uses real data) · **Depends on:** none · **Owner:** Founder, with a Serbian lawyer

## Goal

Make it legally safe for agencies to put their clients' financial documents into StockMind. That means:
- a clear data-protection role model under Serbian law (ZZPL);
- Serbian-language contracts;
- approved sub-processors (cloud, LLM, OCR, email);
- retention and deletion rules aligned with accounting law;
- honest product positioning about what the system does and doesn't decide.

## Why now

The pilot ([E14](E14-pilot-program.md)) needs real SEF invoices, delivery-note photos and bank files. No agency will (or legally can) share them without a signed DPA and a clear answer to "where does our data go, and do AI providers keep it?". Several technical decisions depend on the outcome:
- which LLM and OCR providers and regions are allowed ([E02-T2](E02-agent-runtime.md), [E09-T1](E09-receiving-capture.md));
- retention periods ([E03-T3](E03-data-platform-pipeline.md), [E05-T4](E05-platform-ops.md)).

## Exit criteria

- A record of processing activities and a data map exist and are reviewed by a lawyer.
- The DPA, Terms of Service and privacy policy are in Serbian (with English versions) and ready for agencies to sign.
- A signed-off list of sub-processors and regions exists; the agent routing table may only use providers on it.
- Retention and deletion rules are written down and implemented in storage and backup settings.
- Product wording (UI, emails, contracts) states clearly that StockMind prepares checks and drafts and that people make the decisions.

## Tasks

| ID | Task | Size | Depends on |
|---|---|---|---|
| E06-T1 | Data map and ZZPL role analysis | S | — |
| E06-T2 | DPA, ToS and privacy policy in Serbian | M | E06-T1 |
| E06-T3 | Cross-border transfers and LLM/OCR data terms | M | E06-T1 |
| E06-T4 | Retention and deletion | S | E06-T1 |
| E06-T5 | Product positioning and liability | S | E06-T2 |

---

### E06-T1 — Data map and ZZPL role analysis

**Goal:** Know exactly which personal data we process, for whom, and in which legal role.

**Why:** Under ZZPL (Serbia's law on personal data protection, modelled on the GDPR) our obligations depend on whether we are a processor or a sub-processor, and on what data we hold. Most of the data is company data, but not all of it.

**Scope:**
- Data inventory:
  - user accounts (names, emails, IPs);
  - names of sole traders (preduzetnici) on invoices;
  - names of staff who confirm receipts;
  - contact persons on supplier documents;
  - possibly cashier identifiers in POS exports;
  - free text in claims and comments.
- Role chain: client company (controller) → agency (processor) → StockMind (sub-processor)? Or does the agency act as controller for its own bookkeeping work? **verify** the role chain with the lawyer.
- Lawful basis and purpose for each category.
- Record of processing activities.
- Data flow diagram: browser → API → database / object storage → worker → LLM / OCR providers → email.

**Reuse / change:** Input for [../architecture.md](../architecture.md) (data flow) and for the sub-processor list in E06-T3.

**Acceptance criteria:**
- The written data map covers every table in [E03-T1](E03-data-platform-pipeline.md) that holds personal data.
- The lawyer has confirmed our role(s) in writing.

**Dependencies:** none.

**Size:** S

**Risks / open questions:** **verify** whether we must register anything with, or notify, the Poverenik (Commissioner for Information of Public Importance and Personal Data Protection), or appoint a data protection officer at our size.

---

### E06-T2 — DPA, ToS and privacy policy in Serbian

**Goal:** Contracts agencies can sign quickly.

**Why:** No pilot without a DPA. Lawyer-drafted standard documents make sales faster and stop every agency from negotiating from scratch.

**Scope:**
- Data processing agreement (DPA):
  - subject matter, duration, data categories;
  - security measures (summary of [E05](E05-platform-ops.md));
  - sub-processor list and change notification;
  - assistance with data-subject requests;
  - breach notification time;
  - deletion and return of data at contract end.
- Terms of Service: service description, availability target, acceptable use, liability limits (see E06-T5), payment terms (see [E16](E16-commercial-ops-scale.md)).
- Privacy policy for end users (bookkeepers, owners, staff).
- Pilot addendum: free or discounted period, consent to use anonymised documents for evaluation ([E02-T5](E02-agent-runtime.md), [E14-T2](E14-pilot-program.md)).
- Serbian (Latin script) as the binding version, with an English translation.

**Reuse / change:** none (legal documents, stored outside the code repo or in `docs/legal/`).

**Acceptance criteria:**
- The lawyer has approved the documents.
- The sign-up flow ([E16-T4](E16-commercial-ops-scale.md); manual for the pilot) records which version each agency accepted, and when.

**Dependencies:** E06-T1.

**Size:** M

**Risks / open questions:** Larger agencies may require their own DPA template. Accept redlines only for pilot agencies, and track the differences.

---

### E06-T3 — Cross-border transfers and LLM/OCR data terms

**Goal:** A signed-off list of the external providers that may receive client data, with their regions and data-use terms.

**Why:** Documents are sent to LLM and OCR providers. Agencies will ask whether their data leaves the country, whether it is used for training, and how long providers keep it. Serbia is not in the EU, so transfers abroad follow ZZPL rules.

**Scope:**
- Check whether EU and EEA countries (and the US under any framework) count as adequate for transfers under ZZPL. **verify** the current list of adequate countries published by the Serbian government or Poverenik.
- For each candidate provider (cloud hosting, LLM providers, OCR vendors, email, error tracking), collect:
  - processing region;
  - whether customer data is used for training (must be no);
  - retention of prompts and outputs (prefer zero or short retention);
  - the DPA or terms they offer;
  - certifications (ISO 27001, SOC 2).
- Output: `docs/legal/sub-processors.md`, the list the agent routing table ([E02-T2](E02-agent-runtime.md)) and the OCR choice ([../decisions/005-ocr-vendor.md](../decisions/005-ocr-vendor.md)) must follow.
- Change process: adding a sub-processor means updating the list and notifying agencies per the DPA.

**Reuse / change:** none.

**Acceptance criteria:**
- Every provider used in production is on the list, with region and terms.
- A startup or CI check fails if the routing table contains a model or provider that is not on the approved list (a simple allow-list in config).

**Dependencies:** E06-T1.

**Size:** M

**Risks / open questions:**
- **verify** each provider's EU data residency and zero-retention options for API use; these change often.
- If no strong vision model has suitable EU terms, delivery-note reading may need a dedicated OCR vendor plus a text-only model.

---

### E06-T4 — Retention and deletion

**Goal:** Keep documents exactly as long as the law requires, and delete them reliably after that or at contract end.

**Why:** Accounting documents must be kept for a legal period, but personal data must not be kept longer than needed. Object lock and backups ([E03-T3](E03-data-platform-pipeline.md), [E05-T4](E05-platform-ops.md)) must be configured to match.

**Scope:**
- Retention periods per data type:
  - original invoices and delivery notes (**verify** the period in the Serbian accounting law, Zakon o računovodstvu, believed to be up to 10 years for some records);
  - audit log;
  - agent raw outputs (short, e.g. 12 months);
  - application logs (e.g. 30–90 days);
  - user accounts after removal.
- Who is responsible for legal archiving: probably the agency or the client, with StockMind as a working copy. Decide with the lawyer.
- Contract end:
  - export everything for the agency (documents, case history, approvals) as a ZIP;
  - then delete within the period the DPA promises, including derived data;
  - backups expire on their own schedule (document this).
- Data-subject requests: process for access and deletion of personal data that is not under a legal retention duty.

**Reuse / change:** none; feeds configuration in E03 and E05.

**Acceptance criteria:**
- A written retention table, approved by the lawyer.
- Object-lock and lifecycle rules in storage match the table (checked in staging).
- The "export all and delete tenant" procedure has been run once in staging, and the tenant's data is gone from the database and storage afterwards.

**Dependencies:** E06-T1.

**Size:** S

**Risks / open questions:** Object lock can conflict with deletion at contract end. If we are only a working copy, use shorter locks than the legal archive period.

---

### E06-T5 — Product positioning and liability

**Goal:** Say clearly and consistently what StockMind does: it prepares checks, drafts and evidence, and people decide. Limit our liability accordingly.

**Why:** The prototype says "Not financial advice" on synthetic data. A paid product handling real payments needs reviewed wording: it must avoid sounding like an automated payment or accounting service, and it must stay true to the product's design ("agents never decide alone").

**Scope:**
- Replace "not financial advice" with lawyer-reviewed wording for:
  - the UI footer and the case screens;
  - payment export files (the prototype's "NACRT – NIJE POSLATO / DRAFT – NOT SENT" line stays in spirit);
  - claim drafts (always a draft until a person sends them);
  - the weekly digest.
- Liability limits in the ToS for:
  - missed problems;
  - false holds;
  - SEF deadlines missed because of outages;
  - the correctness of payment files the user imports into e-banking.
- Marketing guidelines: what we may claim. For example, "finds overcharges and missing deliveries before you pay"; never "guarantees" or "automatic payments".
- Clarify that StockMind is not a bank, payment institution or licensed accounting firm, and doesn't send payments. **verify** with the lawyer that generating payment files and IPS QR codes needs no license.

**Reuse / change:**
- `src/report.ts` and `src/payments.ts`: the current disclaimers, as a reference for the new wording.
- `README.md` "not financial advice" note: keep it for the prototype.

**Acceptance criteria:**
- The approved wording is in a shared strings file used by the web app, emails and exports.
- Every export and draft carries the approved notice (checked by a test on the export builders).

**Dependencies:** E06-T2.

**Size:** S

**Risks / open questions:** Agencies may resell or white-label the product. Decide later whether the liability chain changes then.
