// E03-T4 acceptance: enqueuing the same agent job twice makes one agent_call
// row and one provider call. The two jobs run concurrently: the second finds
// the first's reservation in flight, is retried, and then finds it succeeded.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';

import { withTenant } from '../../../packages/db/src/tx.js';
import { seedTwoOrgs } from '../../../packages/db/test/helpers.js';
import { defineAgentJob } from '../src/agentCall.js';
import { startBoss, stopBoss } from '../src/boss.js';
import { startWorker } from '../src/index.js';
import { followUp, parseCasePayload, type CasePayload } from './fixtures/jobs.js';
import { createBossDatabase, jobCount, jobState, SKIP_WITHOUT_DB, waitFor } from './helpers.js';

test('a duplicate agent job enqueue makes one agent_call and one provider call', { skip: SKIP_WITHOUT_DB, timeout: 120_000 }, async () => {
  const t = await createBossDatabase();
  try {
    let calls = 0;
    const extract = defineAgentJob<CasePayload, { invoiceNo: string }>({
      name: 'test.extract',
      parse: parseCasePayload,
      key: (p) => `${p.caseId}:${p.version}`,
      retry: { limit: 5, backoff: { delaySeconds: 1, maxSeconds: 2 } },
      expireInSeconds: 30,
      deadLetter: 'test.extract.dead',
      agent: (p) => ({
        companyId: null,
        task: 'extract_invoice',
        subjectType: 'ap_case',
        subjectId: p.caseId,
        subjectVersion: p.version,
        promptVersion: 'test-1',
        provider: 'fake',
        model: 'fake',
        inputHash: createHash('sha256').update(`${p.caseId}:${p.version}`).digest('hex'),
      }),
      provider: async () => {
        calls += 1;
        await sleep(1000); // long enough for the duplicate to find the reservation in flight
        return { output: { invoiceNo: 'F-1' }, inputTokens: 10, outputTokens: 5, costMicros: 42n };
      },
      handler: async (trx, payload) => {
        await followUp.send(trx, payload);
      },
    });

    const boss = await startBoss({ connectionString: t.appUrl, schedule: false });
    await followUp.createQueues(boss);
    await extract.createQueues(boss);
    const { a } = await seedTwoOrgs(t.app);
    const payload = { orgId: a.orgId, caseId: a.caseId, version: 1 };
    const ids = [
      await withTenant(t.app, a.orgId, (trx) => extract.send(trx, payload)),
      await withTenant(t.app, a.orgId, (trx) => extract.send(trx, payload)),
    ];

    await startWorker(t.app, [extract], { localConcurrency: 2, pollingIntervalSeconds: 0.5 });
    await waitFor('both jobs to complete', async () => {
      const states = await Promise.all(ids.map(async (id) => (await jobState(t.admin, id))?.state));
      return states.every((s) => s === 'completed');
    });

    assert.equal(calls, 1);
    const rows = await withTenant(t.app, a.orgId, (trx) => trx.selectFrom('agent_call').select(['status', 'attempts', 'result', 'cost_micros']).execute());
    assert.deepEqual(
      rows.map((r) => ({ ...r })),
      [{ status: 'succeeded', attempts: 1, result: { invoiceNo: 'F-1' }, cost_micros: 42n }]
    );
    assert.equal(await jobCount(t.admin, followUp.name), 1);
    const processed = await withTenant(t.app, a.orgId, (trx) => trx.selectFrom('processed_job').select('job_key').execute());
    assert.deepEqual(processed.map((r) => r.job_key), [`${extract.name}:${a.caseId}:1`]);
  } finally {
    await stopBoss();
    await t.drop();
  }
});
