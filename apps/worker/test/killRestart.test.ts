// E03-T4 acceptance: a worker killed in the middle of a job and restarted
// runs the job to completion exactly once. Two kill points: inside the
// handler's transaction (nothing committed, the retry does the work) and
// after the commit but before pg-boss marked the job done (the retry finds
// its processed_job key and does nothing).

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { withTenant } from '../../../packages/db/src/tx.js';
import { seedTwoOrgs } from '../../../packages/db/test/helpers.js';
import { startBoss, stopBoss } from '../src/boss.js';
import { advance, followUp } from './fixtures/jobs.js';
import { createBossDatabase, jobCount, jobState, SKIP_WITHOUT_DB, waitFor } from './helpers.js';

const WORKER = fileURLToPath(new URL('./fixtures/worker.ts', import.meta.url));
const REPO = fileURLToPath(new URL('../../../', import.meta.url));

function spawnWorker(databaseUrl: string, hang: string | null): { child: ChildProcess; hanging: Promise<void>; exited: Promise<unknown> } {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: databaseUrl };
  delete env.HANG;
  if (hang) env.HANG = hang;
  const child = spawn(process.execPath, ['--import', 'tsx', WORKER], { cwd: REPO, env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const hanging = new Promise<void>((resolve, reject) => {
    child.once('message', (m) => (m === 'hanging' ? resolve() : reject(new Error(`unexpected message ${String(m)}`))));
    void exited.then(() => reject(new Error('worker exited before it reached the kill point')));
  });
  hanging.catch(() => {}); // a restarted worker never hangs
  return { child, hanging, exited };
}

for (const hang of ['in_tx', 'after_commit'] as const) {
  test(`a worker killed ${hang === 'in_tx' ? 'inside the transaction' : 'after the commit'} and restarted finishes the job exactly once`, { skip: SKIP_WITHOUT_DB, timeout: 120_000 }, async () => {
    const t = await createBossDatabase();
    try {
      const boss = await startBoss({ connectionString: t.appUrl, supervise: false, schedule: false });
      await followUp.createQueues(boss);
      await advance.createQueues(boss);
      const { a } = await seedTwoOrgs(t.app);
      const processed = () => withTenant(t.app, a.orgId, (trx) => trx.selectFrom('processed_job').selectAll().execute());
      const caseRow = () => withTenant(t.app, a.orgId, (trx) => trx.selectFrom('ap_case').select(['state', 'version']).where('id', '=', a.caseId).executeTakeFirstOrThrow());

      const jobId = await withTenant(t.app, a.orgId, (trx) => advance.send(trx, { orgId: a.orgId, caseId: a.caseId, version: 1 }));

      const first = spawnWorker(t.appUrl, hang);
      await first.hanging;
      first.child.kill('SIGKILL');
      await first.exited;
      // Killed inside the transaction: nothing committed. After the commit: all of it.
      assert.equal((await processed()).length, hang === 'in_tx' ? 0 : 1);
      assert.equal((await jobState(t.admin, jobId))?.state, 'active');

      const second = spawnWorker(t.appUrl, null);
      try {
        await waitFor('the job to complete', async () => (await jobState(t.admin, jobId))?.state === 'completed');
      } finally {
        second.child.kill('SIGTERM');
        await second.exited;
      }

      const job = await jobState(t.admin, jobId);
      assert.ok(job && job.retryCount >= 1, 'the killed attempt was retried');
      const rows = await processed();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.job_key, `${advance.name}:${a.caseId}:1`);
      // One state change: a second casTransition from `matching` would have
      // failed the job instead of completing it.
      assert.deepEqual({ ...(await caseRow()) }, { state: 'closed', version: 1 });
      assert.equal(await jobCount(t.admin, followUp.name), 1);
      assert.equal(await jobCount(t.admin, advance.deadLetter), 0);
    } finally {
      await stopBoss();
      await t.drop();
    }
  });
}
