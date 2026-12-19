# Roadmap progress

This file shows where the roadmap stands. Update it in the same PR that finishes a task:
- set the task's status;
- add its branch and commit;
- note anything only partly done or left open;
- recompute the totals at the bottom.

**Statuses**

| Status | Meaning |
|---|---|
| `not started` | No work yet. |
| `implemented` | The code is committed on a branch, but tests have not been run and it is not merged. |
| `verified` | Tests, typecheck and build pass on the branch. |
| `merged` | The branch is merged into `main`. |
| `merged (unverified)` | Merged into `main` before its tests, typecheck and build were run. |
| `partial` | Only part of the task's scope is done. The note says what is left and why. |
| `blocked` | Waiting on an open question (OQ-xx), a decision, or a non-code dependency. |

A task counts as **done** only once it is `merged`.

Last updated: 2026-12-19

## Done or in progress

| Task | Status | Branch | Commit | Based on | Notes |
|---|---|---|---|---|---|
| [E01-T1](epics/E01-domain-extraction.md#e01-t1--monorepo-skeleton) Monorepo skeleton | merged (unverified) | `roadmap/E01-T1-monorepo` | `4743ca4` | `main` | npm workspaces; the prototype stays at the repo root. `package-lock.json` is not updated, because `npm install` failed with an auth error; run it before CI. |
| [E01-T2](epics/E01-domain-extraction.md#e01-t2--remove-io-and-file-coupling-from-domain-code) Remove I/O coupling | merged (unverified) | `roadmap/E01-T2-domain-io` | `d437a2c` | T1 | Domain code is in `packages/domain/src`; `src/data/load.ts` is the fixture loader; root `rootDir` is `"."` and `start` is `node dist/src/index.js`. Known issue (fixed on `roadmap/foundation-e10-rows-fixes`): `missingDocuments` matched by invoice number only, so a case whose Invoice Clerk failed showed up as a missing document; it now also takes the text of unread invoice documents. |
| [E01-T3](epics/E01-domain-extraction.md#e01-t3--typed-sourceref-provenance) Typed `SourceRef` | merged (unverified) | `roadmap/E01-T3-sourceref` | `9be1f28` | T2 | `formatRef` keeps the printed strings identical. A few rows that had no source now cite the whole file. `PaymentOrder.source` is still a string. |
| [E01-T4](epics/E01-domain-extraction.md#e01-t4--money-and-quantity-types) Money and quantity types | partial, merged (unverified) | `roadmap/E01-T4-money` | `2930b81` | T2 | `Minor` (bigint para) and `decimal.js`, which needs `npm install`. The VAT rounding rule is configurable (default per line, half-up) and waits on **OQ-24**. |
| [E01-T5](epics/E01-domain-extraction.md#e01-t5--serbian-validators-pib-mb-account-model-97) Serbian validators | partial, merged (unverified) | `roadmap/E01-T5-account-validation` | `ec45342` | T2 | Only the bank account is done (`normalizeAccount`, `validateAccount`, mod 97). The synthetic accounts and PDFs were patched to valid control digits by `scripts/fix-account-check-digits.ts`. PIB is a **verify** item; MB (**OQ-23**), model 97 (**OQ-21**) and the test fixtures (**OQ-46**) are open. |
| [E01-T6](epics/E01-domain-extraction.md#e01-t6--remove-sorted-input-and-single-location-assumptions) Order and location | merged (unverified) | `roadmap/E01-T6-order-location` | `e1eedbe` | T2 | Functions sort their own input; `locationId` on sales and lots; the Belgrade business day is in `dates.ts` with a per-location cut-off. |
| [E02-T1](epics/E02-agent-runtime.md#e02-t1--agentruntime-interface-and-task-registry) `AgentRuntime` interface | merged (unverified) | `roadmap/E02-T1-agent-runtime` | `462e8d6` | T2 | Interface only, with one module per task in `packages/agents`. `parse(raw, input)` also takes the input, a change from the brief. |

| E01 integration | merged (unverified) | `roadmap/E01-integration` | `55df73c` | T5 | All E01 task branches and E02-T1 merged, in the order T5 → T3 (`7d3625c`) → T6 (`bc2f348`) → T4 (`30d39da`) → E02-T1 (`55df73c`). `moneyJson` now also prints sources through `formatRef`, so one function builds every JSON payload (agent messages, the figure guard, the dashboard). Not yet checked with tests or a typecheck. |
| E03 step 0: rows carry their own `SourceRef` | merged (unverified) | `roadmap/E03-step0-row-sources` | `2208771` | integration | `Sale`, `Purchase` and `Cost` each carry their own `source`; `spanRef(rows)` builds span citations; `Sale.paymentMethod` is `card` or `cash`. New tests cover the card 313.710 / cash 219.410 totals and the `spanRef` output. `line` is kept for sort tie-breaks, and `ap.ts` still uses `ref(FILES.purchases, x.line)`. See [plans/E03-plan.md](plans/E03-plan.md). |
| E03-T4a case state machine (pure part of [E03-T4](epics/E03-data-platform-pipeline.md)) | merged (unverified) | `roadmap/E03-T4a-case-state` | `7efef5e` | step 0 | `caseState.ts` holds the 14 E10 states, the events and the `CASE_TRANSITIONS` table, and `transition()`. The two open E10 rows were not allowed: re-matching an `accepted_in_sef` case, and a rejected approval moving a case to `held` (decided 2026-12-18, added on `roadmap/foundation-e10-rows-fixes`: a rejection holds the case, an accepted case only warns). Choices where E10 is ambiguous: `reading_failed` is allowed only for a new case; `pairing_ambiguous` only from the two awaiting states; 'any open state' means every state except `paid` and `closed`. E10's rule 'nothing moves a case out of held except a new match run' contradicted its own table, which allows held → `rejected_in_sef` and held → `closed`; reworded on `roadmap/foundation-e10-rows-fixes` to 'nothing moves a held case toward payment except a new match run'. |
| [E03-T1](epics/E03-data-platform-pipeline.md) Schema v1 and migrations | merged (unverified) | `roadmap/E03-T1-schema` | `2745da3` | step 0 | Kysely migrations 0001–0009 (about 50 tables); docker compose with `postgres:17` and MinIO; `withTenant(db, orgId, fn)` / `withAdmin`; a jsonb codec for `Minor`, `Decimal` and `SourceRef`; importers and `db:seed:demo`; test template databases. Points to review: `org_membership` has row-level security, so E04 needs another path for the login lookup; the document invoice-number uniqueness is a partial index; the seed treats delivery notes as confirmed receipts and leaves out the corrected invoice 07; dependency versions are unverified. |
| E03-T2 Tenant-isolation suite | merged (unverified) | `roadmap/E03-T2-isolation` | `cb40a2f` | T1 | Tests only: a meta test of the row-level-security policies, the registry run across tenants, direct SQL checks on every tenant table, composite foreign-key checks, pooled-connection reuse, and a source check of `tx.ts`. **Gaps found in T1:** `app_user` can be read and written by any tenant (no row-level security, full grants); links to users aren't limited to the org; any tenant can insert an `organization`; `org_membership` has row-level security, so E04's login lookup needs a security-definer function. |
| E03-T3 Object storage | merged (unverified) | `roadmap/E03-T3-storage` | `a9f47d1` | T1 | `storeDocument` (also needs `companyId`), `openDocument` (returns null when hidden), `checkUpload` limits, the S3 client, and a MinIO init script with object lock and put/get-only access. Retention (OQ-32) and malware scanning (OQ-42) are not built. **Gaps:** a plain upload can add a new version that `openDocument` then serves (store the version id?); deduplication isn't a unique constraint (add `unique (org_id, company_id, sha256)`?). |
| E03-T4 pg-boss pipeline | merged (unverified) | `roadmap/E03-T4-pipeline` | `4bd2392` | T1 + T4a | In `apps/worker`: `installBoss` (run by `db:migrate`), `defineJob` (`send` enqueues inside the caller's transaction and rejects bigint payloads), `runJob` (claims the `processed_job` key first), `casTransition`, `callAgent` / `defineAgentJob` (the three-step pattern), and `admin.ts`. Tests cover kill and restart, duplicate agent calls and stale transitions. **Risks:** the pg-boss 12 API was read from its typings, not run; pg-boss maintenance under an app role with only DML grants is unproven; `ap_case.version` counts invoice versions, not updates. |
| E03-T5 Repositories | merged (unverified) | `roadmap/E03-T5-repositories` | `f74d035` | T1 | `loadDataset`, `loadMatchInputs` and `loadPlanningParams`, with tests against the pinned figures and all 7 cases. **Gaps:** `Product`, `Material`, `Supplier` and `PlanningParams` have no `source`, and `matchInvoice` / `replenishment` still cite files (a domain follow-up like step 0); `item`, `supplier_item` and `recipe_line` have no ordinal column; `receipt_adjustment` and per-item planning rows aren't loaded. |
| E03-T6 Audit log and events | merged (unverified) | `roadmap/E03-T6-audit` | `f5babc2` | T1 | `audit()`, `recordEvent()`, `diff()`, `auditTrail()` / `eventHistory()`, and an empty `actionEndpoints` registry. A job actor is stored as `job`; `company_id` stays null. |

| E03 integration | merged (unverified) | `roadmap/E03-integration` | `711b87d` | T1 | T6 (`2c5d79c`) → T3 (`16f69fc`) → T5 (`8d4df5f`) → T4 (`f2b6d3d`) → T2 (`6b9d7cd`) merged, then the schema fixes (`a2df9d4`) and domain refs (`711b87d`). The only conflicts were in the repositories list. The isolation suite fits every repository entry. |
| E03 schema fixes (migration 0010) | merged (unverified) | `roadmap/E03-schema-fixes` | `9dcec3a` | E03 integration | Approved 2026-12-18: lock down `app_user` (row-level security by membership, no writes by the app role); only owner/support may create an organization; pin the document's object version; `unique (org_id, company_id, sha256)` on documents. |
| E03 domain refs follow-up | merged (unverified) | `roadmap/E03-domain-refs` | `b0ccfa2` | E03 integration | `source` on `Product`, `Material`, `Component` and `PlanningParams`; `source` / `accountSource` on `Supplier`; `registerRef` / `masterRef` on `MatchInput`; `recipeUse()` replaces `RECIPE_USE`. A database test asserts no file-style refs remain. `FILES` / `ref()` stay in the domain only because the seed imports them. Printed changes: lot rows cite a sales span plus `normativi.json`, and the planning-parameters note is reworded (still labelled synthetic). |

| [E02-T4](epics/E02-agent-runtime.md) Prompt versioning and raw-output storage | merged (unverified) | `roadmap/E02-T4-prompt-versioning` | `1f0f60e` | E03 integration | `promptHash` and pinned per-version hashes, with a test that fails when a prompt changes without a version bump; `replay()`; raw outputs stored per attempt without overwrite (`storeAgentOutput` / `openAgentOutput`); a migration with an immutability trigger on `agent_call`. `ProviderResult` gains a required `raw`. The hashes were computed with a throwaway script, so `npm test` must confirm them. Answers that fail to parse aren't stored until E02-T2; S3 needs `s3:GetObjectVersion`. |
| [E07-T3](epics/E07-master-data-onboarding.md) Price lists with validity dates | merged (unverified) | `roadmap/E07-T3-price-lists` | `73d08e1` | E03 integration | `priceLinesOn` and `withinTolerance` (para or %); `createPriceList` / `changePrice` with audit; `loadMatchInputs` uses the price list valid on the delivery date and falls back to the register per supplier; a register-to-price-list importer; a CSV reader. Migration: `price_list_line.supplier_code` and tolerances; `supplier_item_id` is now nullable. Changes: an identical price always passes; `Policy.priceTolerancePct` is optional (the shape needs agreeing with E07-T1). The demo seed has no price lists. |
| [E07-T4](epics/E07-master-data-onboarding.md) Items, supplier items, unit conversion | merged (unverified) | `roadmap/E07-T4-items` | `e4bf1a6` | E03 integration | `convertQty` / `mapLine` in the domain; the `map_items@1` agent, which only proposes and only points at existing item codes; item and supplier-item repositories; the `item_mapping_proposal` table (confirmed by a person, then saved as a `supplier_item`); `mapItemsJob` (not registered, since there is no provider yet). Lines with no code always need a person; nothing marks unmapped items as excluded from analytics. |
| [E10-T1](epics/E10-ap-pipeline.md) Case orchestration | merged (unverified) | `roadmap/E10-T1-orchestration` | `636c85d` | E03 integration | `apps/worker/src/ap/*`: jobs to extract the invoice or note, pair, match and decide; events (only `ap/events.ts` starts agent jobs); a `Provider` seam (fails closed until E02-T2) and a `Pairer` seam (E10-T2). `check_result` and `decision_log` are written with replay fields. Tests: an end-to-end run gives the pinned `decide()` map; idempotency; a price change re-matches only the affected cases; approvals. **Open:** a correction could only be linked from `rejected_in_sef` (fixed on `roadmap/foundation-e10-rows-fixes`: also from `held`, decided 2026-12-18); `check_result unique(match_run_id, name)` broke an invoice that repeats a line code (fixed on `roadmap/foundation-e10-rows-fixes`: migration `20261218_fix_check_result_unique` adds `ordinal`); two types are named `Provider`; claims (E10-T5), manual reading (E10-T6) and pairing (E10-T2) are TODOs. |
| Phase 1 integration | merged (unverified) | `roadmap/phase1-integration` | `d667bba` | E03 integration | E02-T4 (`8fdeab0`) → E07-T4 (`78540ec`) → E07-T3 (`f4482db`) → E10-T1 (`cf43be7`), plus a commit that injects the output store into the pipeline (`d667bba`). Merged to `main` by PR #2 on 2026-12-18 without tests. **Known breakages:** the pinned-prompt test had no `map_items@1` fixture or hash (on `roadmap/foundation-e10-rows-fixes`: fixture added, the hash is a placeholder that makes the test print it, so one test run is still needed); E10-T1's `extract.ts` and E07-T4's `mapItems.ts` computed their own input hash instead of `promptHash`, so `replay()` would report a mismatch (fixed on `roadmap/foundation-e10-rows-fixes`). |

**Next-wave merge note:** E02-T4, E07-T3 and E07-T4 each set `allowUnorderedMigrations` in `migrate.ts` and add to `migrations/index.ts`, so expect small conflicts. E07-T4 and E07-T3 both touch the test fixtures. E02-T4 changes `ProviderResult`, which E10-T1 uses.

**E03 merge note:** T3, T5 and T6 all add to the list in `repositories/index.ts`, so expect small conflicts there. Merge order: T1 → T6 → T3 → T5 → T4 → T2.

### Merged to main on 2026-12-18 (unverified)

| Task | Status | Branch | Commit | Notes |
|---|---|---|---|---|
| Foundation: E10 transition rows and fixes | merged (unverified) | `roadmap/foundation-e10-rows-fixes` (PR #4) | `d954871` | A rejected approval → `held`; a correction can be linked from `held`; `accepted_in_sef` is not re-matched (warning event only). `check_result.ordinal`; `missingDocuments`; `promptHash` everywhere. |
| [E07-T2](epics/E07-master-data-onboarding.md) Suppliers and account workflow | merged (unverified) | `roadmap/E07-T2-suppliers` (PR #5) | `663360c` | A new account is always pending, citing its invoice; only a person confirms (not the one who entered it, with a note); confirming re-matches. Not built: APR prefill (OQ-26), UBL accounts (OQ-09). |
| [E10-T6](epics/E10-ap-pipeline.md) Manual reading | merged (unverified) | `roadmap/E10-T6-manual-reading` (PR #6) | `ac0708a` | `enterReading()` is verified against the text layer; user `SourceRef`s; `rereadCase`. New transition `needs_manual_reading → awaiting_receipt`. A manual reading of a document without a text layer is always held (policy call). |
| [E07-T6](epics/E07-master-data-onboarding.md) Price-list extraction agent | merged (unverified) | `roadmap/E07-T6-price-list-extraction` | `ca38c64` | `extract_price_list@1` (text PDF); every quote a whole line, every value printed; a person confirms before a price list is created. Not built: scans, Excel, rebates. |
| [E10-T2](epics/E10-ap-pipeline.md) Pairing by reference | merged (unverified) | `roadmap/E10-T2-pairing` | `3b6d97f` | A real `Pairer` (supplier PIB + note number); `ap_case_receipt` for several receipts; ambiguous pairs go to `awaiting_pairing`, and a person confirms. Not built: unpairing (needs a decision against invariant 4), several invoices for one receipt, UBL reference (OQ-09). |
| [E10-T5](epics/E10-ap-pipeline.md) Claims and hold explanations | merged (unverified) | `roadmap/E10-T5-claims` | `d8eb2cf` | `explain_hold@1`; `case.draft_claim` (draft only, once per version, only if our reading verified). **The claim wording needs a pilot bookkeeper's review.** A draft can go stale within a version. |
| [E10-T4](epics/E10-ap-pipeline.md) Decision policy | merged (unverified) | `roadmap/E10-T4-decision-policy` | `9232341` | A versioned per-company `Policy` (one `priceTolerance`, `approvalBelowLimit`, `approvers`, `blockingWarnings`); a policy change re-decides open cases; `decision_log.amount`; replay. |
| [E10-T3](epics/E10-ap-pipeline.md) New checks | merged (unverified) | `roadmap/E10-T3-new-checks` | `afa181a` | `duplicate_invoice`, `duplicate_amount` (warning), `already_paid`, `bank_account_changed`, `recurring_amount` (two-way), `price_tolerance`, missing-documents report. Not built: OQ-24, OQ-25, storno (E08-T4), `no_match_manual`. |
| [E13-T1](epics/E13-payments-accounting-export.md) Payment batches | merged (unverified) | `roadmap/E13-T1-payment-batches` | `8825fad` | draft → exported → paid / cancelled, all by a person; `decide()` re-run on add and export; confirmed accounts only; one open order per case. Not built: E13-T2, T3, T4, T6. |

**Known follow-ups after these merges:**
- the prompt hashes for `map_items@1`, `extract_price_list@1` and `explain_hold@1` are `UNPINNED`; one test run prints them;
- `batches.ts` (E13-T1) and `replayDecisions` (E10-T4) call `decide()` without E10-T3's two-way `matchType`, so a two-way case can't be batched or replayed correctly yet;
- `rereadCase` (E10-T6) is not two-way aware;
- every database match now also runs the history checks, so the worker tests that count `check_result` rows may need adjusting;
- the dashboard has no label for `price_tolerance`;
- `items.test.ts` inserts a `succeeded` `agent_call` without a stored output, which the E02-T4 constraint forbids.

**Decisions still open:**
- unpairing (E10-T2);
- whether a manual reading with only user sources counts as verified (E10-T6);
- whether `accepted_in_sef` cases belong in batches (E13 says ready / approved only).

### Merged to main on 2026-12-19 (unverified): login and apps

| Task | Status | Commit | Notes |
|---|---|---|---|
| [E04-T1](epics/E04-identity-access-audit.md) Authentication | merged (unverified) | `cb66cc6` | Hono and better-auth 1.7: Google OAuth and email magic links (existing users only); in-app TOTP for agency admins and bookkeepers (our own step, since the plugin only challenges password sign-ins); a `stockmind_auth` role without BYPASSRLS; Mailpit; `GET /api/me`. No per-account TOTP lockout yet. |
| [E04-T2](epics/E04-identity-access-audit.md) Roles and `can()` | merged (unverified) | `a042fb9` | Six roles, a permission table, `requirePermission`, `GET /api/companies`, `mfa.verified`, audited membership changes. **Check:** only owners and approvers can approve. |
| [E04-T3](epics/E04-identity-access-audit.md) Invitations | merged (unverified) | `d1114df` | Single-use, 7-day, hashed, revocable links; accepted with Google or a magic link (email must match); removing a member ends their sessions; Team page. An invited bookkeeper has no company assignments until someone sets them (no UI yet). |
| [E04-T4](epics/E04-identity-access-audit.md) Approvals with identity | merged (unverified) | `0ad23fc` | `POST /api/cases/:id/approvals` (version, decision id, IP, user agent); step-up above 2× the limit within 5 minutes; `GET /api/approvals/pending`. |
| [E07-T1](epics/E07-master-data-onboarding.md) Onboarding wizard (part) | partial, merged (unverified) | `d771b3c` | 8 resumable steps. Not built: register prefill (OQ-26), SEF connection (OQ-01). **Check:** bookkeepers can't create companies (`can()`); own bank accounts are confirmed immediately. |
| [E11-T1](epics/E11-bookkeeper-workspace.md) App shell | merged (unverified) | `2a13515` | React + Vite, CSS modules design system, sr-Latn and en, role menus, PWA shell, disclaimer footer. |
| [E11-T2](epics/E11-bookkeeper-workspace.md) Inbox (part) | partial, merged (unverified) | `464d3af` | Cross-company inbox with filters, counts and the held reason with sources. SEF deadline column empty until E08-T4. |
| [E11-T4](epics/E11-bookkeeper-workspace.md) Master data screens (part) | partial, merged (unverified) | `083b670` | Suppliers, account confirmation (different person plus a note, re-matches), price lists and CSV import, item mapping. Not built: Excel, scans, policy editor. |
| [E11-T5](epics/E11-bookkeeper-workspace.md) Month-end and period lock (part) | partial, merged (unverified) | `6ebbb8e` | Checklist; closing and reopening (admin only, audited); triggers refuse case changes and approvals in a closed month. A refused job lands in the dead-letter queue and nothing replays it. |
| [E12-T1](epics/E12-owner-app-approvals.md) Owner home | merged (unverified) | `2777a6b` | Mobile-first; waiting, held (with explanation) and upcoming; sources per figure; PNG icons and install prompt. |
| [E12-T2](epics/E12-owner-app-approvals.md) Approval card | merged (unverified) | `c9ee39d` | Evidence with quotes and documents (`/api/cases/:id/evidence`, `/api/documents/:id/content`); confirm dialog; step-up redirect and automatic retry; `case_changed` reload. |
| [E12-T3](epics/E12-owner-app-approvals.md) Notifications (part) | partial, merged (unverified) | `e9a12bc` | Approval-request emails and the daily digest (worker jobs, idempotent, per-user preferences); push subscription only. Not built: production mail provider (ADR 001), web-push sending, Viber/SMS (OQ-39). |
| [E12-T5](epics/E12-owner-app-approvals.md) Hold explanations for owners | merged (unverified) | `6c50577` | Held-case detail view; a deterministic sentence per check (sr and en, figures only from check data); agent text re-verified before it is shown. |

**Still blocked:** E11-T3 case detail (E08-T5, E09-T2), E12-T4 receiving entry point (E09-T3), E05 (ADR 001), E08, E09, E13-T2..T5, E15, E16; E06 and E14 are non-code.

## Decisions taken

| Date | Decision |
|---|---|
| 2026-12-02 | [ADR 003](decisions/003-agent-runtime-and-mozaik.md) accepted (our own `AgentRuntime`; Mozaik optional). |
| 2026-12-02 | [ADR 004](decisions/004-money-types.md) accepted (integer para plus decimals). |
| 2026-12-02 | npm workspaces, not pnpm. |
| 2026-12-18 | [ADR 002](decisions/002-pg-boss.md) accepted (pg-boss). |
| 2026-12-18 | [ADR 007](decisions/007-migrations.md) accepted (Kysely with its Migrator). |
| 2026-12-18 | E03 decisions D1–D10 accepted as recommended ([plan](plans/E03-plan.md)). |
| 2026-12-18 | E10 rows decided prototype-like: a rejected approval → `held`; a correction can be linked from `held`; `accepted_in_sef` is not re-matched. |
| 2026-12-18 | Work is merged straight to `main` without review, at the user's request. |
| 2026-12-19 | [ADR 006](decisions/006-auth.md) accepted: better-auth with Google OAuth plus email magic links, and in-app TOTP for agency admins and bookkeepers. OQ-38 resolved. API: Hono. Web: React + Vite with plain CSS modules. |
| 2026-12-18 | The three open E10 transitions, prototype-like: a rejected approval moves `needs_approval` → `held`; a corrected invoice can be linked from `held` as well as `rejected_in_sef` (`matching`, version + 1); an `accepted_in_sef` case is not re-matched on changed inputs, only a warning event is recorded. ([E10](epics/E10-ap-pipeline.md)) |

## Next up

- **E03:** the plan is in [plans/E03-plan.md](plans/E03-plan.md). It needs decisions D1–D10 (including [ADR 002](decisions/002-pg-boss.md) and [ADR 007](decisions/007-migrations.md)), a working `npm install`, and step 0 (a small E01 follow-up so rows carry their own `SourceRef`).

Everything else is blocked on [open questions](open-questions.md), pilot samples ([E14-T2](epics/E14-pilot-program.md)) or E03.

## Totals

Sizes as in the [README](README.md): S = 3 days, M = 10 days, L = 20 days, the top of each range. The roadmap is 90 tasks and about 770 developer-days.

| Scope | Implemented (not yet merged) | Merged (unverified) |
|---|---|---|
| Whole roadmap, by task count | 0% | ≈ 40% (≈ 36 of 90; partials counted ½) |
| Whole roadmap, by effort | 0% | ≈ 39% (≈ 300 of 770 days) |
| Phase 0 (E01–E06, ≈ 232 days) | 0% | ≈ 55% (E04 done) |
| E01 | 0% | ≈ 90% |
| E03 | 0% | ≈ 100% (all 6 tasks) |
| E02 | 0% | ≈ 30% (T1, T4) |
| E04 | 0% | 100% |
| E07 | 0% | ≈ 75% (T2, T3, T4, T6; T1 partial) |
| E11 | 0% | ≈ 55% (T1; T2, T4, T5 partial) |
| E12 | 0% | ≈ 70% (T1, T2, T5; T3 partial) |
| E10 | 0% | 100% (T1–T6) |
| E13 | 0% | ≈ 15% (T1) |
