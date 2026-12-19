// Approvals with identity (E04-T4): what an approval row needs besides the
// user, case version, amount and time it already has (0007):
// - decision_id and input_hash: the needs_approval decision the approver saw
//   (decision_log), so the approval is tied to that snapshot of the checks,
//   policy and inputs, not only to the version;
// - ip and user_agent of the request that recorded it.
// Nullable, because the table is append-only (0009) and rows written before
// this migration (and by the worker's tests, which play the approver) have
// none; POST /api/cases/:id/approvals always sets them. The app role still
// has no UPDATE or DELETE on approval.

import type { Kysely } from 'kysely';

import { asOwner, SHA256 } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table approval
  add column decision_id uuid,
  add column input_hash text check (input_hash ~ ${SHA256}),
  add column ip text,
  add column user_agent text,
  add foreign key (org_id, decision_id) references decision_log (org_id, id);
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table approval
  drop column user_agent,
  drop column ip,
  drop column input_hash,
  drop column decision_id;
`
  );
