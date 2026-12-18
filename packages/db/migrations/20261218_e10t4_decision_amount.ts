// E10-T4, replayable decisions: decide() depends on the checks of the match
// run, the policy snapshot, the approvals and the amount to pay (above the
// approval limit or not). decision_log had the first three (check_result by
// match_run_id, policy, the approval rows) but not the amount, so a ready or
// needs_approval decision couldn't be replayed from the log alone. The amount
// in para, as decide() saw it.
//
// decision_log is immutable (0009), so rows written before this migration keep
// amount null; replayDecision reports them as not replayable unless held. New
// rows written by case.decide always set it.

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table decision_log add column amount bigint;
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table decision_log drop column amount;
`
  );
