// Node entry point: tsx apps/api/src/server.ts (or the built dist). Reads the
// configuration from the process environment (.env.example lists it).

import { serve } from '@hono/node-server';

import { createDb } from '../../../packages/db/src/client.js';
import { startBoss, stopBoss } from '../../worker/src/boss.js';
import { createApp } from './app.js';
import { createAuthDb } from './authDb.js';
import { loadConfig } from './config.js';
import { smtpMailer } from './mailer.js';

const config = loadConfig();
const appDb = createDb(config.databaseUrl);
const authDb = createAuthDb(config.databaseAuthUrl);
// Approvals send case.decide in the request's transaction (routes/approvals.ts).
// Confirming a bank account or changing a price list sends re-match jobs
// (E11-T4); the API only sends, the worker runs them.
await startBoss({ connectionString: config.databaseUrl, supervise: false, schedule: false });
const { app } = createApp({ config, appDb, authDb, mailer: smtpMailer(config.smtp) });

const server = serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(`api listening on http://localhost:${port}`);
});

async function shutdown(): Promise<void> {
  server.close();
  await stopBoss({ graceful: true, timeout: 10_000 });
  await Promise.all([appDb.destroy(), authDb.destroy()]);
}
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
