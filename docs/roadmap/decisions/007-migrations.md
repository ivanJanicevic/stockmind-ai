# ADR 007: Database migrations and query layer

**Status:** accepted (2026-12-18) · **Epic:** [E03](../epics/E03-data-platform-pipeline.md)

## Context
We need versioned schema migrations, row-level security policies written in SQL, and typed queries from TypeScript. The existing `data/schema.sql` is an unused draft with no tenancy, and will be replaced.

## Options
1. **SQL-first migrations plus a typed query builder** (for example Kysely, or node-pg-migrate with typed queries). Row-level security and policies are plain SQL, and queries are typed.
2. **An ORM with schema-in-TypeScript** (for example Drizzle or Prisma). Fast CRUD; row-level security and `SET LOCAL` per transaction need care.
3. **Raw SQL with `pg`.** Maximum control, no types.

## Recommendation
Option 1. Pick the concrete tool at the start of E03-T1 with a one-day spike: a migration with a row-level-security policy, plus one typed repository running inside a `SET LOCAL app.org_id` transaction.

## Decision
Tool: Kysely with its built-in Migrator; migrations run raw SQL, table types are written by hand ([E03 plan](../plans/E03-plan.md), D2).

## Consequences
- Every new table has a migration, a row-level-security policy, and an entry in the tenant-isolation test suite (E03-T2).
