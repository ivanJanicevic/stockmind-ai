# ADR 003: Agent runtime, and the role of Mozaik

**Status:** accepted (2026-12-02) · **Epic:** [E02](../epics/E02-agent-runtime.md)

## Context
The prototype runs every agent through `@mozaik-ai/core` 6.0.0 (`runLoop`, `RuntimeState`, a Monitoring participant). We found these problems for production:
- **Errors can't be tied to a call.** `runLoop` returns void, and its errors only surface as process-level `unhandledRejection`. A retry therefore re-runs **all** pending loops, and one tenant's rate limit would pause every tenant.
- **Keys are process-wide.** Provider keys are environment variables read inside Mozaik, so there are no per-tenant keys or budgets.
- **State is in memory.** There is no persistence.
- **The package is changing.** The Mozaik docs say `@mozaik-ai/core` "will be sunset" in favour of `@jigjoy/mozaik-agent`.

Mozaik was a hackathon sponsor platform, and we may want to keep the relationship.

## Options
1. **Our own `AgentRuntime` interface** (contract in [architecture.md](../architecture.md#4-agent-runtime)) with a default adapter on the provider SDKs, or on a thin multi-provider library with structured outputs. Mozaik is an optional second adapter.
2. **Mozaik as the core runtime.** Keeps the relationship, but carries the problems above and the platform risk.
3. **Our own runtime and no Mozaik at all.** Simplest, but loses the demo continuity and the relationship.

## Recommendation
Option 1.
- The production path uses the default adapter.
- The Mozaik adapter passes the same contract tests and is used for demos or later, if `@jigjoy/mozaik-agent` solves the problems above (**verify** when it is released).

Which multi-provider library or SDKs the default adapter uses is decided inside E02-T2.

## Consequences
- We own retries, routing, metering and budgets: about 3–4 weeks in E02.
- We control cost, tenant isolation and error handling.
