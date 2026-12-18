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

import { sql } from 'kysely';

import { transition, type CaseEvent, type CaseState } from '../../../packages/domain/src/caseState.js';
import { recordEvent } from '../../../packages/db/src/audit.js';
import type { Tx } from '../../../packages/db/src/tx.js';

export class CaseTransitionError extends Error {
  constructor(
    message: string,
    readonly reason: 'invalid' | 'stale'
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
    .executeTakeFirst();
  if (!row) throw new CaseTransitionError(`case ${caseId} is no longer ${expectedState} at version ${expectedVersion}`, 'stale');
  await recordEvent(trx, 'case.transitioned', { entity: 'ap_case', id: caseId }, { from: expectedState, event, to: row.state, version: row.version });
  return row;
}
