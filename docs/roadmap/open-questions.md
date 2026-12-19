# Open questions

Every **verify** marker in this roadmap is listed here. These are external facts we believe but have not confirmed from an official source. **Do not build on one until it is resolved.**

How to use this file:
- When you resolve a question, write the answer and a link to the source in the **Answer** column, and set **Status** to `resolved`.
- If the answer changes a task, update that epic file too.

Owners:
- **F** = founder
- **A / B / C** = developers, as in the [README](README.md) staffing
- **L** = lawyer

## SEF (e-invoicing)

| ID | Question | Why it matters | Blocks | Owner | How to resolve | Status | Answer |
| --- | --- | --- | --- | --- | --- | --- | --- |
| OQ-01 | How does a bookkeeping agency get authorized access to many client companies' SEF accounts? One API key per company created by the client, or a delegation model? Can one key serve many companies? | Decides the whole onboarding flow and our biggest adoption risk ([R2](risks.md)) | E08-T1, E07-T1 | F | Ask 2 pilot agencies how they work today; official SEF documentation | open | |
| OQ-02 | Exact SEF API endpoints and payloads: list purchase invoices, changes since a timestamp, download XML/PDF, accept/reject, statuses | Without them E08 can't start | E08-T1…T5 | B | Official SEF API docs / Swagger; contract tests on the SEF demo environment | open | |
| OQ-03 | Does SEF offer push notifications or webhooks, or only polling? | Sync design and latency | E08-T2 | B | Official docs | open | |
| OQ-04 | SEF API rate limits | Sync frequency, backfill speed, scale | E08-T2, E16-T6 | B | Official docs; test on demo | open | |
| OQ-05 | Can the API list or download invoices older than N days, for a 3–6 month backfill? | Onboarding bootstrap (E07-T5) | E08-T2, E07-T5 | B | Official docs; test on demo | open | |
| OQ-06 | Legal deadline for accepting or rejecting a purchase invoice, and what happens when the buyer does nothing | The bookkeeper's main daily risk; inbox sorting | E08-T4, E11-T2 | F + L | Law text / Ministry of Finance guidance | open | |
| OQ-07 | Full list of SEF invoice statuses and their meaning | Status mirroring on cases | E08-T4 | B | Official docs | open | |
| OQ-08 | Limits on the reject comment: length, allowed characters | Prefilled reject reasons | E08-T5 | B | Official docs; test on demo | open | |
| OQ-09 | Which UBL elements the Serbian profile uses for: delivery-note reference, supplier bank account, payment model and reference, VAT category codes, billing reference of credit/debit notes | UBL parser, pairing, payment references, corrections | E08-T3, E08-T6, E07-T2, E13-T2 | B | Official Serbian UBL profile + real pilot XML samples (E14-T2) | open | |
| OQ-10 | Document type codes in Serbian UBL (invoice, credit note, debit note, advance) | Which types we support in the MVP; the rest go to manual | E08-T3 | B | Official profile + samples | open | |
| OQ-11 | Must our own company issue sales invoices to agencies through SEF, and via which API? | Billing (E16) | E16-T2 | F | Accountant + official docs | open | |
| OQ-12 | E-otpremnica (electronic delivery note): is it mandatory, from when, for whom; format (UBL DespatchAdvice?); API access | Future pre-fill of receipts | E09-T5 | B | Official announcements and docs | open | |

## Fiscal POS (ESIR)

| ID | Question | Why it matters | Blocks | Owner | How to resolve | Status | Answer |
| --- | --- | --- | --- | --- | --- | --- | --- |
| OQ-13 | Full mapping from ESIR tax label (Ђ, Е, …) to VAT rate and category | Correct net revenue and margins | E15-T1 | A | Tax Administration technical guide | open | |
| OQ-14 | ESIR receipt types and transaction types, and how vendors label them in exports; which to exclude (training, copy, pro-forma); how refunds link to the original receipt | Correct sales figures | E15-T1 | A | Technical guide + real exports from pilot cafés | open | |
| OQ-15 | Is there any taxpayer portal or API with receipt-level journals, or only vendor exports? | How POS data gets in | E15-T1 | A | Tax Administration docs; ask POS vendors | open | |
| OQ-16 | Which POS vendors cafés use most | Which import adapters to build first | E15-T1 | F | Survey of pilot agencies' clients | open | |

## Banks and payments

| ID | Question | Why it matters | Blocks | Owner | How to resolve | Status | Answer |
| --- | --- | --- | --- | --- | --- | --- | --- |
| OQ-17 | The import format of each pilot client's bank's corporate e-banking (fixed-width text, XML, CSV, ISO 20022 pain.001); whether Halcom-based platforms share one format | Payment file export | E13-T3 | B | Real sample files and specs from pilot agencies and banks | open | |
| OQ-18 | Is ISO 20022 (pain.001) corporate import available after the NBS ISO 20022 migration? | One format instead of many | E13-T3 | B | NBS publications; ask banks | open | |
| OQ-19 | NBS IPS QR specification: field tags (we expect K, V, C, R, N, I, SF, S, RO), character limits, encoding, amount format; do all major banks' apps accept it? | Universal payment fallback | E13-T4 | B | Official NBS IPS QR specification; test with 3 bank apps | open | |
| OQ-20 | Which payment codes (šifra plaćanja) apply to utilities and services, beyond 221 for goods | Correct payment orders | E13-T2 | B | NBS payment code list | open | |
| OQ-21 | Details of model 97 references (control digit placement, allowed length) | Valid references | E01-T5, E13-T2 | A | NBS specification | open | |
| OQ-22 | Bank statement export formats per bank (proprietary text/XML, ISO 20022 camt.053) | Automatic payment reconciliation | E16-T5 | B | Sample files from pilot agencies | open | |

## Identifiers, VAT and registers

| ID | Question | Why it matters | Blocks | Owner | How to resolve | Status | Answer |
| --- | --- | --- | --- | --- | --- | --- | --- |
| OQ-23 | The MB (company registration number) check-digit algorithm | Validation in onboarding | E01-T5 | A | APR / official definition; test on published numbers | open | |
| OQ-24 | VAT rounding per line or per document, compared with SEF UBL totals | Money types; `line_total` / `invoice_total` checks | E01-T4, E08-T3 | A | Official profile + real XML samples | open | |
| OQ-25 | Which supplier types are not VAT payers and so send invoices outside SEF; reverse-charge cases relevant to cafés | Share of invoices needing OCR; VAT handling | E09, E10-T3 | F | Accountant from a pilot agency | open | |
| OQ-26 | Do APR and NBS registers offer machine access (company data, accounts by PIB), and on what terms? | Prefill in onboarding | E07-T1, E07-T2 | F | Register websites and terms of use | open | |
| OQ-27 | Do pilot agencies use the standard Serbian chart of accounts with their own sub-accounts? | GL account suggestion | E15-T7 | F | Ask pilot agencies | open | |
| OQ-28 | Which accounting packages pilot agencies use, and do they have an import format? | Month-end export | E13-T5 | F | Ask pilot agencies; vendor docs | open | |
| OQ-29 | How do agencies record VAT for purchase invoices today, and how does SEF's VAT recording interact with it? | Month-end export content | E13-T5 | F | Ask pilot agencies | open | |

## Legal and data protection

| ID | Question | Why it matters | Blocks | Owner | How to resolve | Status | Answer |
| --- | --- | --- | --- | --- | --- | --- | --- |
| OQ-30 | Our role chain under ZZPL: client company (controller) → agency (processor) → us (sub-processor)? | DPA structure | E06-T1, E06-T2 | L | Lawyer | open | |
| OQ-31 | Is the EU on Serbia's adequacy list, and how are transfers to US LLM providers covered? Is any registration or notification needed? | Provider choice; hosting region | E06-T3, E02-T2, ADR 001 | L | Lawyer + Poverenik publications | open | |
| OQ-32 | Retention periods for accounting documents (Zakon o računovodstvu), and deletion at contract end | Storage design; object lock period | E06-T4, E03-T3 | L | Law text + lawyer | open | |
| OQ-33 | Consent chain for using real pilot documents in evals (the client's data via the agency) | Eval sets, OCR bake-off | E14-T2, E02-T5, E09-T1 | L | Lawyer; add to the pilot DPA | open | |
| OQ-34 | Must data stay inside Serbia for any pilot agency, or is the EU acceptable? | Hosting region | ADR 001 | F | Ask pilot agencies + lawyer | open | |
| OQ-35 | Is professional liability insurance available for this kind of software? | Liability for wrong payments | E06-T5 | F | Insurance broker | open | |

## Vendors and tools

| ID | Question | Why it matters | Blocks | Owner | How to resolve | Status | Answer |
| --- | --- | --- | --- | --- | --- | --- | --- |
| OQ-36 | Serbian Latin and Cyrillic support of each OCR candidate | OCR choice | E09-T1, ADR 005 | B | Vendor docs + the bake-off | open | |
| OQ-37 | Which LLM providers offer EU processing and written no-training terms for our use | Model routing table | E02-T2, E06-T3 | A + L | Provider terms | open | |
| OQ-38 | Does the candidate auth library (e.g. better-auth) meet our needs: TOTP MFA, magic links, sessions? | Auth choice | E04-T1, ADR 006 | C | One-day spike | resolved | Yes, checked in better-auth 1.7.30's source (github.com/better-auth/better-auth): the `two-factor` plugin (TOTP, 6/8 digits, backup codes), the `magic-link` plugin (`sendMagicLink`, `expiresIn`, hashed tokens) and the Kysely adapter (database sessions). Chosen together with Google OAuth (ADR 006, 2026-12-19). |
| OQ-39 | Viber Business messaging pricing and Serbian providers | Owner notifications later | E12-T3 | F | Provider quotes | open | |
| OQ-40 | Does `@jigjoy/mozaik-agent` solve per-call errors, persistence and per-tenant keys? | Whether Mozaik can return to the main path | E02-T6, ADR 003 | A | Package docs once released | open | |
| OQ-41 | The current e-invoicing and fiscalisation rules in the first neighbouring country we target | Regional expansion | E16-T7 | F | Official sources at the time | open | |
| OQ-42 | Which managed malware-scanning option fits the chosen cloud, for uploaded documents? | Upload security | E03-T3 | C | Cloud provider docs | open | |
| OQ-43 | Does the chosen cloud provider's data-processing terms match the DPA we sign with agencies? Is the error-tracking tool hosted in the EU? | Sub-processor list | E05-T1, E05-T2, E06-T2 | C + L | Provider terms | open | |
| OQ-44 | Do SEF API keys expire, and how do companies regenerate them? | Reconnect flow and alerts | E05-T3, E08-T1 | B | Official SEF docs | open | |
| OQ-45 | Does generating payment files and IPS QR codes for clients need any license or registration? | Legal basis of E13 | E06-T5, E13 | L | Lawyer | open | |
| OQ-46 | Known valid public PIBs and accounts (e.g. state institutions) to use as test fixtures for the checksum validators | Validator tests | E01-T5 | A | Public registers and official websites | open | |
