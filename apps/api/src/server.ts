// Node entry point: tsx apps/api/src/server.ts (or the built dist). Reads the
// configuration from the process environment (.env.example lists it).

import { serve } from '@hono/node-server';

import { createDb } from '../../../packages/db/src/client.js';
import { createApp } from './app.js';
import { createAuthDb } from './authDb.js';
import { loadConfig } from './config.js';
import { smtpMailer } from './mailer.js';

const config = loadConfig();
const appDb = createDb(config.databaseUrl);
const authDb = createAuthDb(config.databaseAuthUrl);
const { app } = createApp({ config, appDb, authDb, mailer: smtpMailer(config.smtp) });

const server = serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(`api listening on http://localhost:${port}`);
});

async function shutdown(): Promise<void> {
  server.close();
  await Promise.all([appDb.destroy(), authDb.destroy()]);
}
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
