// Jobs for the worker tests. `advance` closes a case (one state change) and
// sends one `followUp` job, like a pipeline step. With HANG=in_tx the
// handler stops inside its transaction, after its writes and before commit,
// and tells the parent test process so it can SIGKILL the worker there.

import { casTransition } from '../../src/casTransition.js';
import { defineJob } from '../../src/defineJob.js';

export interface CasePayload {
  orgId: string;
  caseId: string;
  version: number;
}

export function parseCasePayload(data: unknown): CasePayload {
  const d = (data ?? {}) as Record<string, unknown>;
  if (typeof d.orgId !== 'string' || typeof d.caseId !== 'string' || typeof d.version !== 'number') throw new TypeError('expected { orgId, caseId, version }');
  return { orgId: d.orgId, caseId: d.caseId, version: d.version };
}

export const hangForever = () => new Promise<never>(() => {});

// No worker: the tests only count these.
export const followUp = defineJob<CasePayload>({
  name: 'test.follow-up',
  parse: parseCasePayload,
  key: (p) => `${p.caseId}:${p.version}`,
  retry: { limit: 0, backoff: false },
  expireInSeconds: 60,
  deadLetter: 'test.follow-up.dead',
  handler: async () => {},
});

export const advance = defineJob<CasePayload>({
  name: 'test.advance',
  parse: parseCasePayload,
  key: (p) => `${p.caseId}:${p.version}`,
  retry: { limit: 3, backoff: false },
  expireInSeconds: 2, // a killed attempt is retried after 2 s
  deadLetter: 'test.advance.dead',
  handler: async (trx, payload) => {
    await casTransition(trx, payload.caseId, 'matching', payload.version, 'case_closed');
    await followUp.send(trx, payload);
    if (process.env.HANG === 'in_tx') {
      process.send?.('hanging');
      await hangForever();
    }
  },
});
