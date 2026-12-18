// A worker process for the kill-and-restart test. DATABASE_URL is the test
// database's app login. HANG=in_tx stops inside the handler's transaction;
// HANG=after_commit stops after the transaction committed but before pg-boss
// marks the job completed. Either way the parent SIGKILLs this process.

import { createDb } from '../../../../packages/db/src/client.js';
import { startBoss, stopBoss } from '../../src/boss.js';
import { advance, followUp, hangForever } from './jobs.js';

const db = createDb();
const boss = await startBoss({ superviseIntervalSeconds: 1, monitorIntervalSeconds: 1, schedule: false });
await followUp.createQueues(boss);
await advance.createQueues(boss);
await boss.work<unknown>(advance.name, { pollingIntervalSeconds: 0.5 }, async (batch) => {
  for (const job of batch) {
    await advance.process(db, job);
    if (process.env.HANG === 'after_commit') {
      process.send?.('hanging');
      await hangForever();
    }
  }
});

process.once('SIGTERM', async () => {
  await stopBoss({ graceful: false });
  await db.destroy();
  process.exit(0);
});
