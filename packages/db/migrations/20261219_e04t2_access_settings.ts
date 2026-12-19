// Per-company access settings for the can() policy (E04-T2,
// packages/domain/src/access.ts AccessSettings): whether the client owner may
// accept and reject in SEF, and whether one person may both confirm a bank
// account and export a payment batch paying it. null = the defaults (both
// off). company already has row-level security (0002), so the column needs
// no policy of its own; stockmind_auth's column grants don't include it.

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table company add column access_settings jsonb check (access_settings is null or jsonb_typeof(access_settings) = 'object');
`
  );

export const down = (db: Kysely<any>) => asOwner(db, `alter table company drop column access_settings;`);
