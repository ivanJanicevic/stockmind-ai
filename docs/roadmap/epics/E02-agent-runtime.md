# E02 — Agent runtime

**Phase:** 0 (Foundations) · **Depends on:** E01, E03 (for metering tables) · **Owner:** Dev A (with Dev B for evals)

## Goal

Build our own small agent runtime: a typed `AgentRuntime` interface that runs one agent task with per-call errors, model routing, structured outputs, budgets, metering, prompt versioning and evals. Mozaik becomes an optional adapter behind it, not the core.

## Why now

The prototype's agent layer can't serve more than one run in one process:
- `runLoop` returns nothing; its errors only surface through process-level `unhandledRejection` handlers.
- On any error, every pending loop is re-run.
- Retry and fallback state is global: `modelIndex`, `useStructuredOutput`, `retryScheduled`.
- The rate limiter and token counter live in process memory.
- Provider keys are environment variables read inside Mozaik.

With many tenants, one client's rate limit would pause and re-run every client's work, and we couldn't bill or cap AI cost per agency. Mozaik's own docs say `@mozaik-ai/core` "will be sunset", so depending on it is a platform risk (see [../decisions/003-agent-runtime-and-mozaik.md](../decisions/003-agent-runtime-and-mozaik.md)).

## Exit criteria

- Every agent kind runs through `AgentRuntime.run(task, input, ctx)` and returns an `AgentResult` value: success, or a classified error with `retryable`.
- One failing call is retried on its own; no other call is affected.
- Every call is recorded in `agent_call` with org, company, task, prompt version, model, tokens, cost and latency.
- Per-org monthly budgets and per-case call caps are enforced; exceeding one sends the work to the manual path.
- A CI check fails if a prompt changes without a version bump.
- `npm run eval <task>` reports field accuracy, verification pass rate and cost per document on the golden set.

## Tasks

| ID | Task | Size | Depends on |
|---|---|---|---|
| E02-T1 | `AgentRuntime` interface and task registry | M | E01-T2 |
| E02-T2 | Default provider adapter with routing and per-call errors | M | E02-T1 |
| E02-T3 | Metering, budgets and shared rate limits | M | E02-T2, E03-T1 |
| E02-T4 | Prompt versioning and raw-output storage | S | E02-T1, E03-T3 |
| E02-T5 | Eval harness | M | E02-T2 |
| E02-T6 | Optional Mozaik adapter | S | E02-T1 |

---

### E02-T1 — `AgentRuntime` interface and task registry

**Goal:** Define the contract between the orchestrator (deterministic code) and agents, and turn each agent from `src/agents.ts` into a self-contained, versioned task module.

**Why:** Today the prompts, schemas and parsers live in one file, and they are wired up in `src/index.ts` with global state. A clear contract lets us swap providers or runtimes, test tasks without any provider, and keep the rule "agents return data, code decides" (see [../invariants.md](../invariants.md)).

**Scope:**
- Interfaces in `packages/agents`:
  ```ts
  interface AgentTask<I, O> {
    name: TaskName;               // 'extract_invoice' | 'extract_note' | 'classify_document' | 'extract_price_list'
                                  // | 'map_items' | 'map_columns' | 'draft_claim' | 'explain_hold'
                                  // | 'analyst_stock' | 'analyst_sales' | 'analyst_margin' | 'planner' | 'digest'
    version: string;              // e.g. "extract_note@3"
    route: 'vision_extract' | 'cheap_text' | 'writer';   // routing class, not a model id
    render(input: I): { system: string; user: string; images?: Buffer[] };
    schema: JsonSchema;           // strict: all properties required, no nullables
    parse(raw: string): Parsed<O>;
    verify?(out: O, input: I): string[];   // e.g. verifyNote, unsourcedFigures
  }
  interface AgentRuntime {
    run<I, O>(task: AgentTask<I, O>, input: I, ctx: {
      orgId: string; companyId: string; subjectId: string;   // case or snapshot id
      idempotencyKey: string;                                 // task:subject:version:inputHash
    }): Promise<AgentResult<O>>;
  }
  type AgentResult<O> =
    | { ok: true; output: O; callId: string; model: string; usage: Usage; costMicros: number }
    | { ok: false; callId: string; error: { kind: 'rate_limited' | 'provider_unavailable' | 'quota'
        | 'invalid_output' | 'verification_failed' | 'budget_exceeded' | 'timeout' | 'content_refused';
        retryable: boolean; detail: string } };
  ```
- One module per task under `packages/agents/tasks/`, each with its prompt (INPUT, TASK, OUTPUT, RULES, as in the prototype), strict schema, parser, optional verifier and version.
- Port the existing tasks: Invoice Clerk → `extract_invoice`, Receiving Clerk → `extract_note`, Stock/Sales/Margin analysts, Inventory Planner, Claims Writer → `draft_claim`, Reviewer → `digest`.
- Tenant data in prompts (company name, claim signature, locale) comes from the input, never from constants.
- Agents have no tools that write state or enqueue work.

**Reuse / change:**
- `src/agents.ts`: prompts (`INVOICE_CLERK`, `RECEIVING_CLERK`, `STOCK_ANALYST`, `SALES_ANALYST`, `MARGIN_ANALYST`, `INVENTORY_PLANNER`, `CLAIMS_WRITER`, `REVIEWER`), schemas (`INVOICE_SCHEMA`, `NOTE_SCHEMA`, `FINDINGS_SCHEMA`, `CLAIM_SCHEMA`, `REVIEW_SCHEMA`), message builders (`documentMessage`, `rowsMessage`, `claimMessage`, `reviewMessage`).
- `src/documents.ts`: `parseInvoice`, `parseNote`, `verifyInvoice`, `verifyNote`.
- `src/findings.ts`: `parseFindings`, `parseReview`.
- `src/parsing.ts`: `extractJson`, `parseVerification`, `unsourcedFigures`.

**Acceptance criteria:**
- Each task has unit tests that run with no provider: render → snapshot, parse of a recorded answer → expected output, verify → expected problems.
- The existing parser tests (`test/documents.test.ts`, `test/findings.test.ts`, `test/parsing.test.ts`) pass against the new modules.
- No task imports from `apps/*` or reads environment variables.

**Dependencies:** E01-T2.

**Size:** M

**Risks / open questions:** The analysts and the reviewer were designed for one batch run over a whole café. In production they run on weekly snapshots ([E15](E15-pos-analytics-digest.md)); their inputs may need reshaping then. Keep the prompts as they are until E15.

---

### E02-T2 — Default provider adapter with routing and per-call errors

**Goal:** The production implementation of `AgentRuntime`. It calls LLM providers directly, routes each task to an ordered list of models, and classifies every error per call.

**Why:** Removes the prototype's global retry state (`handleModelError`, `modelIndex`, `useStructuredOutput`, "re-run all pending loops") and the dependence on process-level error handlers.

**Scope:**
- A routing table: route → ordered list of models, each with: provider, model id, whether strict JSON schema is supported, max input, price per million tokens, region.
- Per call:
  - timeout;
  - strict structured output if the model supports it, otherwise JSON mode plus `extractJson` (decided from the table, not discovered at runtime);
  - error classification: 429 short vs daily quota, 5xx, timeout, schema rejected, refusal, invalid JSON, verification failed;
  - retry with backoff for retryable errors (the pg-boss job does the outer retry; the adapter does at most one quick retry);
  - fall back to the next model in the route on provider errors.
- Image input for the `vision_extract` route (delivery-note photos, [E09](E09-receiving-capture.md)).
- Provider API keys come from KMS-encrypted secrets ([E05-T3](E05-platform-ops.md)), not from env vars read by a library.
- Choose a thin layer: the official provider SDKs, or one multi-provider library with structured outputs (record it in [../decisions/003-agent-runtime-and-mozaik.md](../decisions/003-agent-runtime-and-mozaik.md)).
- Only providers and regions approved in [E06-T3](E06-legal-compliance.md) may appear in the routing table.

**Reuse / change:**
- Port the logic of `rateLimitInfo`, `describeError` and `isShortRateLimit` from `src/index.ts`, made provider-neutral (today it parses Gemini's `retryDelay`).
- `src/events.ts`: `answerText` is no longer needed once we call providers directly.

**Acceptance criteria:**
- Tests with a fake provider:
  - a 429 on call A retries only call A, and calls B and C finish normally;
  - a 503 on the first model falls back to the second model, and the fallback is recorded on the `agent_call` row;
  - an invalid-JSON answer returns `{ ok: false, error.kind: 'invalid_output' }`;
  - a verifier failure returns `verification_failed`, not success.
- No module-level mutable state in the adapter (a lint rule or review checklist).
- One live smoke test per configured provider (run manually, not in CI).

**Dependencies:** E02-T1.

**Size:** M

**Risks / open questions:**
- **verify** which providers offer EU data processing and no-training terms for our use (this decides which models are allowed).
- Strict-schema support differs between providers and model versions. Keep the capability in the table and cover it with contract tests.

---

### E02-T3 — Metering, budgets and shared rate limits

**Goal:** Know exactly what every agent call costs, per agency and per client company, and stop spending when a limit is reached.

**Why:** The prototype only keeps one global token total and no cost at all. We will sell per client company with an AI fair-use cap ([E16](E16-commercial-ops-scale.md)), and a runaway loop or a flood of documents must not burn money.

**Scope:**
- Write one `agent_call` row per call: org, company, subject (case or snapshot), task, prompt version, model, idempotency key (unique), status, error kind, input and output tokens, `cost_micros`, latency, raw-output storage key.
- A price table per model (versioned, so old calls keep the price they had).
- An `ai_budget` per org per month:
  - a soft limit (notify the agency admin and us);
  - a hard limit: `run` returns `budget_exceeded` before calling the provider, and the case goes to the manual path ([E10-T6](E10-ap-pipeline.md)).
- A per-case call cap per case version (for example at most 6 agent calls). Exceeding it means `budget_exceeded`.
- A shared rate limiter across workers: a token-bucket row per provider and per org in Postgres (`SELECT … FOR UPDATE`), so several worker processes respect the provider's limits together.
- Usage report: per org, per company, per task, per day.

**Reuse / change:** Replaces the `tokens` and `calls` counters and the `callQueue` / `callTimes` / `pumpQueue` limiter in `src/index.ts`.

**Acceptance criteria:**
- A test pushes an org past its hard limit: the next call returns `budget_exceeded` without hitting the provider, and the case is marked for manual reading.
- Two worker processes running at once never exceed the configured requests per minute (integration test against a fake provider).
- The idempotency key is unique: running the same task twice for the same subject, version and input returns the stored result instead of calling again.
- The usage report figures equal the sum of the `agent_call` rows.

**Dependencies:** E02-T2, E03-T1.

**Size:** M

**Risks / open questions:** Token estimates before the call are approximate. Check the budget with a conservative estimate and always record the real usage after the call.

---

### E02-T4 — Prompt versioning and raw-output storage

**Goal:** A prompt can never change silently, and every answer can be inspected later.

**Why:** When a bookkeeper asks "why was this held?" months later, we must be able to show which prompt and model read the document and what they answered. Prompt changes alter behaviour as much as code changes do.

**Scope:**
- Each task has a `version` string. A CI test hashes `render()` output for fixed inputs (plus the schema) and compares it with a committed hash per version. Changing the prompt without bumping the version fails CI.
- Raw provider output (the full answer text) is stored in object storage under the call id, with a retention period aligned with [E06-T4](E06-legal-compliance.md).
- `agent_call.prompt_version` and `model` are always set.

**Reuse / change:** New code in `packages/agents`; storage from [E03-T3](E03-data-platform-pipeline.md).

**Acceptance criteria:**
- Editing one word of a prompt without changing `version` makes CI fail with a clear message.
- For any `agent_call` row an admin can open the raw output.

**Dependencies:** E02-T1, E03-T3.

**Size:** S

**Risks / open questions:** Raw outputs may contain personal data (sole-trader names, staff names). Apply the same encryption and retention as documents.

---

### E02-T5 — Eval harness

**Goal:** Measure every agent task's quality and cost on a golden set, so prompt or model changes are decided by numbers.

**Why:** Accuracy of reading delivery notes and non-SEF invoices is what decides false holds and missed problems. Without evals, every model upgrade is a gamble.

**Scope:**
- `packages/agents/evals/<task>/`: golden cases (input document plus expected output). Start with the synthetic set; add anonymised pilot documents with consent ([E14-T2](E14-pilot-program.md)).
- Modes:
  - **replay** (in CI): recorded outputs run through the parsers and verifiers; this catches parser regressions with no provider cost;
  - **live** (manual or nightly): real calls; reports per-field accuracy, verification pass rate, cost per document and latency.
- Merge rule: a prompt or model change is merged only if live eval shows no regression on key fields (quantity, unit price, expiry, totals).
- Shadow mode: a new prompt version runs on live traffic in parallel, its output is logged but not used, and it is compared with the active version before switching.
- Corrected cases (a bookkeeper fixed a field) become new golden cases.

**Reuse / change:**
- `test/ideal.ts`: `idealInvoice` / `idealNote` generate the expected answers for the synthetic set.
- `src/documents.ts`: `verifyInvoice`, `verifyNote` as the eval's verification step.

**Acceptance criteria:**
- `npm run eval extract_note` prints field accuracy, verification pass rate and cost per document.
- CI runs the replay mode for every task.
- Shadow mode can be switched on per task version with a config flag, and its results appear in a comparison report.

**Dependencies:** E02-T2.

**Size:** M

**Risks / open questions:** We need consent and anonymisation for real documents (see [E06](E06-legal-compliance.md)). Until the pilot starts, the golden set is synthetic only and will overestimate accuracy.

---

### E02-T6 — Optional Mozaik adapter

**Goal:** Keep the hackathon path alive (demo, relationship with JigJoy) without making Mozaik part of the production path.

**Why:** The demo and slides show Mozaik; it is useful for the story. But `@mozaik-ai/core` is documented as being sunset in favour of `@jigjoy/mozaik-agent`, and its error model doesn't support per-call errors.

**Scope:**
- Implement `AgentRuntime` over Mozaik (`@mozaik-ai/core`, or `@jigjoy/mozaik-agent` if it is stable; **verify** the status and API of `@jigjoy/mozaik-agent`).
- It must pass the same contract tests as the default adapter where possible; document the gaps.
- Mozaik Network stays visibility-only and can never block a run (prototype rule).
- Not enabled in production configuration.

**Reuse / change:**
- `src/index.ts`: `run`, `register`, the Monitoring participant (reference only).
- `src/events.ts`: `answerText`, `WhenInferenceCompleted`.

**Acceptance criteria:**
- Running the synthetic scenario with `AGENT_RUNTIME=mozaik` produces the same decisions as the default adapter.
- The production config can't select the Mozaik adapter (startup check).

**Dependencies:** E02-T1.

**Size:** S (can be deferred to after the pilot)

**Risks / open questions:** If Mozaik's API changes, drop the adapter rather than maintain it.
