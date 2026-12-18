# StockMind AI: production roadmap

This folder is the plan for turning the hackathon prototype (JigJoy hackathon, Agents in Finance track, **won**) into a product we can sell. It is written for teammates who have not read the code.

## Vision

StockMind checks supplier invoices for small hospitality and retail businesses before anyone pays them. For each invoice it asks:
- Was this delivered?
- Is it at the agreed price?
- Is it already paid?
- Is the bank account the right one?

Clean invoices are prepared for payment. Doubtful ones are held, with the evidence and a supplier claim already drafted. A person always makes the final decision.

The **first paying customer is the Serbian bookkeeping agency.** One bookkeeper serves 20–50 small companies (cafés, shops, bakeries), so one sale brings many companies onto the platform. Café owners approve payments and see insights. Café staff confirm deliveries from their phones.

## Decisions already made

| Topic | Decision |
| --- | --- |
| First customer | Bookkeeping agencies (knjigovodstvene agencije). Cafés are their clients, invited by the agency. |
| Stack | TypeScript/Node, reusing the prototype's domain code. Mozaik becomes an **optional** adapter behind our own agent-runtime interface ([ADR 003](decisions/003-agent-runtime-and-mozaik.md)). |
| Market | Serbia first: SEF e-invoices, ESIR fiscal POS, Serbian banks / IPS QR, ZZPL. The design must allow other countries later. |
| Architecture | A modular monolith: one Postgres with row-level security, a pg-boss job queue, object storage, EU hosting. See [architecture.md](architecture.md). |

## How to read this folder

| Document | What it covers |
| --- | --- |
| [client-flow.md](client-flow.md) | **Start here.** What an agency, a bookkeeper, an owner and café staff actually do, step by step. Each step is marked deterministic code, agent proposal, or human decision. |
| [architecture.md](architecture.md) | Target system: modules, data model, event pipeline, agent runtime, and what we reuse from `src/`. |
| [invariants.md](invariants.md) | The hackathon's trust rules and how production enforces them. These rules are what we sell. |
| [serbia-integrations.md](serbia-integrations.md) | SEF, ESIR, banks, IPS QR, checksums, VAT, data protection: what we know and what we still need to verify. |
| [epics/](epics/) | 16 epics, each with detailed tasks. |
| [decisions/](decisions/) | Architecture decision records (ADRs), status *proposed* until the team agrees. |
| [progress.md](progress.md) | **What's done:** status, branch and commit for every finished or started task, and overall progress. Update it when a task is finished. |
| [open-questions.md](open-questions.md) | Everything marked **verify**, with an owner and how to resolve it. |
| [risks.md](risks.md) | The main risks and how we reduce them. |
| [glossary.md](glossary.md) | Serbian accounting and tax terms used in these documents. |

Each epic file has a goal, why it matters now, exit criteria, and a task table. Each task then gets its own section: goal, why, scope, what to reuse or change in the repo, acceptance criteria, dependencies, size and risks.

**Sizes** (one developer): **S** up to 3 days, **M** up to 2 weeks, **L** up to 4 weeks.

**verify** means the statement is our current understanding of an external fact (an API, a law, a bank format) and has not been confirmed from the official source yet. Never build on a **verify** item without resolving it in [open-questions.md](open-questions.md) first.

## Phases

| Phase | Goal | Rough length (3 devs + founder) | Epics |
| --- | --- | --- | --- |
| 0. Foundations | Prototype code becomes a library; database, queue, auth, ops, legal basis | 6–8 weeks | E01–E06 |
| 1. Pilot MVP | 3 pilot agencies run their real accounts-payable flow on StockMind | 10–14 weeks | E07–E14 |
| 2. Owner value | POS data, stock, margins, planning and a weekly digest for café owners | 8–10 weeks | E15 |
| 3. Scale and commercial | Billing, support, self-serve, reconciliation, regional readiness | ongoing | E16 |

## Epics

| ID | Epic | Phase | Depends on | Owner (suggested) | Status |
| --- | --- | --- | --- | --- | --- |
| [E01](epics/E01-domain-extraction.md) | Domain extraction and hardening | 0 | none | Dev A | in progress, see [progress](progress.md) |
| [E02](epics/E02-agent-runtime.md) | Agent runtime | 0 | E01 | Dev A/B | in progress, see [progress](progress.md) |
| [E03](epics/E03-data-platform-pipeline.md) | Data platform and pipeline | 0 | E01 | Dev A | not started |
| [E04](epics/E04-identity-access-audit.md) | Identity, access and audit | 0 | E03 | Dev C | not started |
| [E05](epics/E05-platform-ops.md) | Platform operations | 0 | E03 | Dev C | not started |
| [E06](epics/E06-legal-compliance.md) | Legal and compliance (non-code) | 0 | none | Founder | not started |
| [E07](epics/E07-master-data-onboarding.md) | Master data and client onboarding | 1 | E01, E03, E04 | Dev A/C | not started |
| [E08](epics/E08-sef-integration.md) | SEF integration | 1 | E03, E05 | Dev B | not started |
| [E09](epics/E09-receiving-capture.md) | Receiving capture (delivery-note photos) | 1 | E02, E03, E04 | Dev B | not started |
| [E10](epics/E10-ap-pipeline.md) | AP pipeline: pairing, matching, decision, claims | 1 | E01, E02, E03, E07 | Dev A | not started |
| [E11](epics/E11-bookkeeper-workspace.md) | Bookkeeper workspace (web) | 1 | E04, E10 | Dev C | not started |
| [E12](epics/E12-owner-app-approvals.md) | Owner app and approvals (PWA) | 1 | E04, E11 | Dev C | not started |
| [E13](epics/E13-payments-accounting-export.md) | Payments and accounting export | 1 | E10 | Dev B | not started |
| [E14](epics/E14-pilot-program.md) | Pilot program (non-code) | 1 | E06 | Founder | not started |
| [E15](epics/E15-pos-analytics-digest.md) | POS, analytics, planning, weekly digest | 2 | E02, E03, E12 | Dev A/B | not started |
| [E16](epics/E16-commercial-ops-scale.md) | Commercial operations and scale | 3 | E14 | all | not started |

**Critical path to the pilot:** E01 → E03 → E10, with E08 and E09 running in parallel, then E11, E12, and E13 (batches and IPS QR first).

**Start in week 1:** E14-T2, collecting real samples (SEF XMLs, delivery-note photos, bank import files) from the pilot agencies. Without those samples, the UBL parser (E08), the OCR choice (E09) and the bank exports (E13) are guesswork.

**Suggested staffing:**
- **Dev A:** domain code and pipeline (E01, E03, E10).
- **Dev B:** integrations (E08, E09, E13).
- **Dev C:** web, auth, ops (E04, E05, E11, E12).
- **Founder:** legal and the pilot (E06, E14).

## What exists today

The prototype in `src/` is a single-run command-line program for one synthetic café („Plava Šolja“, synthetic data, RSD). It reads files from `data/`, runs about 20 agents through Mozaik, and writes `out/review.md` and `out/payment-draft.csv`. It is decision support on synthetic data, not financial advice, and it never sends a payment or an e-mail.

Most of its domain logic is pure and reusable. The orchestration in `src/index.ts`, the file loaders and the dashboard have to be rewritten. The full reuse map is in [architecture.md](architecture.md#what-we-reuse-from-the-prototype).
