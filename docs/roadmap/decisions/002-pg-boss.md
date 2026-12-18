# ADR 002: Job queue on Postgres (pg-boss)

**Status:** accepted (2026-12-18) · **Epic:** [E03](../epics/E03-data-platform-pipeline.md)

## Context
The batch run becomes event-driven jobs: document received → extract → verify → match → decide, plus schedules. Jobs must be:
- idempotent;
- retried with backoff;
- visible when they fail (a dead-letter queue);
- enqueued **in the same transaction** as the state change, so a crash never loses or duplicates a step.

## Options
1. **pg-boss** on our Postgres. Transactional enqueue, cron schedules, retries and dead letters, no new infrastructure.
2. **BullMQ + Redis.** Fast and popular, but a second datastore, and the enqueue is not transactional with our state (it needs an outbox).
3. **Temporal or another workflow engine.** Powerful durable workflows, but heavy to run and to learn for a team this size.

## Recommendation
pg-boss, with our own small state-machine helper for `ap_case` transitions.

Expected load (about 20k documents a day at 50 agencies) is far within Postgres limits.

## Consequences
- One database to back up and monitor.
- If job volume ever outgrows Postgres, the job interface lets us swap the queue without touching pipeline steps.
