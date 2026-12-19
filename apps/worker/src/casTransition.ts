// A compare-and-set case transition. The domain's transition() says whether
// the event is allowed from the state the caller read; the UPDATE only
// applies if the row still has that state and version. A concurrent change
// (another job moved the case, a correction bumped the version) makes it
// fail instead of overwriting, so the caller's job retries on fresh data.
//
// ap_case.version is the invoice version (1, then +1 per corrected invoice or
// credit note, 0007_ap), not a per-update counter: only correction_linked
// bumps it. The state check is what makes two transitions from the same
// state race-free.
//
// The period lock (E11-T5) is enforced by the database: a transition of a
// case dated in a closed month is refused by the ap_case trigger (migration
// 20261219_e11t5_period_lock), reported here as reason 'period_locked'. The
// transaction is aborted then, so the job fails and is retried, and ends in
// its dead-letter queue unless an agency admin reopens the month first.
// TODO(E11-T5 follow-up): replay a dead-lettered job refused by the lock
// after the month is reopened.

import { sql } from 'kysely';

import { transition, type CaseEvent, type CaseState } from '../../../packages/domain/src/caseState.js';
import { recordEvent } from '../../../packages/db/src/audit.js';
import { isPeriodLockedError } from '../../../packages/db/src/repositories/monthEnd.js';
import type { Tx } from '../../../packages/db/src/tx.js';

export class CaseTransitionError extends Error {
  constructor(
    message: string,
    readonly reason: 'invalid' | 'stale' | 'period_locked'
  ) {
    super(message);
    this.name = 'CaseTransitionError';
  }
}

export async function casTransition(
  trx: Tx,
  caseId: string,
  expectedState: CaseState,
  expectedVersion: number,
  event: CaseEvent
): Promise<{ state: CaseState; version: number }> {
  const next = transition(expectedState, event);
  if (!next.ok) throw new CaseTransitionError(`case ${caseId}: ${next.error}`, 'invalid');
  const row = await trx
    .updateTable('ap_case')
    .set((eb) => ({
      state: next.state,
      state_changed_at: sql<Date>`now()`,
      updated_at: sql<Date>`now()`,
      ...(event === 'correction_linked' ? { version: eb('version', '+', 1) } : {}),
    }))
    .where('id', '=', caseId)
    .where('state', '=', expectedState)
    .where('version', '=', expectedVersion)
    .returning(['state', 'version'])
    .executeTakeFirst()
    .catch((error: unknown) => {
      if (isPeriodLockedError(error)) throw new CaseTransitionError(`case ${caseId}: ${error instanceof Error ? error.message : 'its period is closed'}`, 'period_locked');
      throw error;
    });
  if (!row) throw new CaseTransitionError(`case ${caseId} is no longer ${expectedState} at version ${expectedVersion}`, 'stale');
  await recordEvent(trx, 'case.transitioned', { entity: 'ap_case', id: caseId }, { from: expectedState, event, to: row.state, version: row.version });
  return row;
}
