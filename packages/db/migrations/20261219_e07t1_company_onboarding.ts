// Company onboarding progress (E07-T1): the wizard steps a person has
// completed, so the wizard can be left and resumed (apps/api
// routes/companies.ts ONBOARDING_STEPS). Only progress: whether a company has
// locations, a default bank account, an owner or suppliers is read from those
// tables, not from here. company already has row-level security (0002), so
// the column needs no policy of its own; stockmind_auth's column grants don't
// include it.

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table company add column onboarding_done text[] not null default '{}'
  check (onboarding_done <@ array['company', 'locations', 'bank_accounts', 'policy', 'owner', 'suppliers', 'sef', 'review']::text[]);
`
  );

export const down = (db: Kysely<any>) => asOwner(db, `alter table company drop column onboarding_done;`);
