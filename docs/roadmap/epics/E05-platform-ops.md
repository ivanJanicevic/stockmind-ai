# E05 — Platform operations

**Phase:** 0 (Foundations), continuing through all phases · **Depends on:** E03 · **Owner:** Dev C

## Goal

Run StockMind as a reliable hosted service with:
- separate environments and repeatable deploys;
- logs, metrics and alerts we can act on;
- safe handling of secrets;
- tested backups and disaster recovery;
- a security baseline fit for financial data.

## Why now

The prototype has no deployment at all: `console.*` logging only, no health endpoint, no Docker or infrastructure code, and secrets in a local `.env`. A pilot with real agency data needs these basics on day one. Adding them after the fact is slower and riskier.

## Exit criteria

- dev, staging and prod environments, created from infrastructure-as-code; a merge to `main` deploys to staging, and a manual promote deploys to prod; migrations run on deploy.
- Structured logs carry org, company, case and job ids. Dashboards show queue depth, job latency, agent cost per day and SEF sync lag, and alerts page someone.
- SEF API keys and provider keys are envelope-encrypted with KMS; no secrets live in env files in prod.
- Point-in-time recovery is on, a restore has been rehearsed, and RPO ≤ 15 min / RTO ≤ 4 h are documented and met in the rehearsal.
- CSP, CSRF protection, dependency scanning and a real `SECURITY.md` are in place.

## Tasks

| ID | Task | Size | Depends on |
|---|---|---|---|
| E05-T1 | Environments and deploy | M | E03-T1 |
| E05-T2 | Observability | M | E05-T1 |
| E05-T3 | Secrets and key management | S | E05-T1 |
| E05-T4 | Backups and disaster recovery | S | E05-T1 |
| E05-T5 | Security baseline | M | E04 |

---

### E05-T1 — Environments and deploy

**Goal:** Repeatable, low-drama deploys of `apps/api`, `apps/worker` and `apps/web`.

**Why:** A team of 2–4 can't afford manual servers. Agencies expect the service to be available during working hours, and deploys must not interrupt running jobs.

**Scope:**
- Hosting per [../decisions/001-hosting.md](../decisions/001-hosting.md). Recommendation: one cloud in an EU region, for example AWS eu-central-1:
  - managed Postgres with point-in-time recovery;
  - S3 with versioning and object lock;
  - KMS;
  - SES for email;
  - containers for `api` and `worker` (ECS Fargate or similar).

  A simpler EU PaaS with managed Postgres is an acceptable alternative.
- Infrastructure as code (Terraform or the CDK).
- Three environments: dev (local Docker Compose with Postgres and an S3 emulator), staging (pilot-like, synthetic data only), prod.
- CI/CD: build images, run migrations, deploy staging on merge to `main`, promote to prod manually.
- Worker shutdown waits for running jobs (pg-boss graceful stop) so deploys don't kill work halfway.
- A health endpoint (`/healthz`) and a readiness endpoint that checks the database.

**Reuse / change:** `.github/workflows/ci.yml` (extend into a deploy pipeline).

**Acceptance criteria:**
- `docker compose up` gives a working local stack with the demo tenant seeded.
- A deploy to staging completes in one CI run without manual steps.
- A deploy during an active job lets the job finish or retry, never lose it (tested in staging).

**Dependencies:** E03-T1.

**Size:** M

**Risks / open questions:** **verify** the cloud provider's data-processing terms against the DPA we sign with agencies ([E06](E06-legal-compliance.md)).

---

### E05-T2 — Observability

**Goal:** See problems before agencies do.

**Why:** Failures will be quiet: a SEF sync that stops, an OCR vendor that degrades, an agent cost spike, jobs piling up in a dead-letter queue. Bookkeepers will notice only when an invoice deadline is missed.

**Scope:**
- Structured JSON logs with `orgId`, `companyId`, `caseId`, `jobId`, `agentCallId` and a request id; no document content or personal data in logs.
- Error tracking (Sentry or similar, EU data region; **verify** EU hosting for the chosen tool).
- Metrics and dashboards:
  - queue depth and age per job type, job failure rate, dead-letter count;
  - SEF sync lag per connection and SEF API error rate;
  - agent calls, failure kinds, cost per day per org;
  - OCR latency and failure rate;
  - API latency and error rate.
- Alerts:
  - SEF sync lag over 1 hour;
  - any dead-letter jobs;
  - org budget at 80 % and 100 %;
  - error-rate spikes;
  - invoices nearing their SEF deadline with no action (business alert, see [E08-T4](E08-sef-integration.md)).
- A simple on-call rota and runbooks for the top alerts.

**Reuse / change:** Replaces `console.*` in the prototype.

**Acceptance criteria:**
- A failing job in staging shows up in error tracking with its org and case id within one minute.
- Each alert has a runbook link.
- A test asserts that log output for a processed invoice contains no line items or amounts.

**Dependencies:** E05-T1.

**Size:** M

**Risks / open questions:** Keep tool count low; one hosted observability vendor is better than three.

---

### E05-T3 — Secrets and key management

**Goal:** Store each company's SEF API key and our provider keys so a database leak alone doesn't expose them.

**Why:** A SEF API key lets someone accept or reject invoices on behalf of a company. That is high risk. Today keys are environment variables read by libraries.

**Scope:**
- Envelope encryption: each secret is encrypted with a data key, which is encrypted with a KMS master key. The database stores only the ciphertext (`sef_connection.encrypted_key`).
- Decryption only in the worker, only at use time, never logged.
- Key rotation procedure for the master key; re-entering a SEF key when the company rotates it.
- Provider API keys (LLM, OCR, email) in the cloud secret manager, injected at runtime.
- Access to the secret manager restricted to the worker's role.

**Reuse / change:** Replaces `GEMINI_API_KEY` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` env vars and `src/config.ts` `loadConfig` key checks.

**Acceptance criteria:**
- A database dump contains no plaintext SEF keys (test against a seeded connection).
- The API process can't decrypt SEF keys (only the worker role can); this is verified in staging.
- Rotating the master key keeps all connections working.

**Dependencies:** E05-T1.

**Size:** S

**Risks / open questions:** **verify** whether SEF API keys expire and how companies regenerate them; this affects the reconnect UX in [E08-T1](E08-sef-integration.md).

---

### E05-T4 — Backups and disaster recovery

**Goal:** We can lose a server, a region component or a bad migration without losing client data.

**Why:** Agencies store evidence for financial decisions with us. Losing it is a legal and business disaster.

**Scope:**
- Postgres point-in-time recovery with at least 30 days of history; daily snapshots copied to a second region within the EU.
- Object storage versioning plus object lock (documents can't be deleted within the retention period, [E06-T4](E06-legal-compliance.md)).
- A written restore runbook (database to a point in time; single-tenant restore into a separate database for "we deleted something" cases).
- A restore rehearsal before the pilot, then every quarter.
- Targets: RPO ≤ 15 minutes, RTO ≤ 4 hours.

**Reuse / change:** none.

**Acceptance criteria:**
- The rehearsal restores staging to a chosen timestamp within the RTO, and a data check (row counts, a sample of documents) passes.
- The runbook is in the repo and was followed by someone other than its author.

**Dependencies:** E05-T1.

**Size:** S

**Risks / open questions:** Deleting a tenant at contract end vs backups that still hold the data. Document how long backups keep deleted data (part of the DPA, [E06-T2](E06-legal-compliance.md)).

---

### E05-T5 — Security baseline

**Goal:** Standard web security plus the controls a financial-data customer will ask about.

**Why:** Agencies will ask security questions before signing, and some clients will want proof. The prototype's dashboard serves inline scripts and loads fonts from a third-party CDN, and `SECURITY.md` is boilerplate with no contact address.

**Scope:**
- HTTP security headers: strict CSP (no inline scripts; self-host fonts), HSTS, `X-Content-Type-Options`, frame-ancestors none.
- CSRF protection on all state-changing requests (same idea as the prototype's `x-stockmind-token`, now per session).
- Input validation on every API endpoint (schemas); upload checks from [E03-T3](E03-data-platform-pipeline.md).
- Dependency scanning and automatic update PRs; secret scanning in CI.
- Admin impersonation for support: read-only by default, always audited, visible to the agency in its audit view.
- A real `SECURITY.md` with a contact address and response times.
- A short threat model covering:
  - invoice fraud via a changed bank account;
  - SEF key theft;
  - cross-tenant leaks;
  - prompt injection in supplier documents (a PDF telling the agent to "approve this invoice").

  Mitigation for prompt injection: agents have no tools and can't change state, and every value is verified against the document (see [../invariants.md](../invariants.md)).
- An external penetration test before commercial launch (planned in [E16-T6](E16-commercial-ops-scale.md)).

**Reuse / change:**
- `src/dashboard.ts`: the CSRF token idea and the path-traversal-safe document route regex.
- `SECURITY.md`: rewrite.

**Acceptance criteria:**
- Security headers pass an automated scan (e.g. a CI check against staging).
- A request without a valid CSRF token is rejected on every mutating endpoint (test enumerates the endpoints).
- The threat model is written and reviewed by the team; each threat links to its mitigation or a task.

**Dependencies:** E04.

**Size:** M

**Risks / open questions:** Prompt injection can't make an agent approve anything (agents don't decide), but it could make an extraction look plausible and wrong. The verifiers (`verifyInvoice`, `verifyNote`) are the defence; keep them mandatory.
