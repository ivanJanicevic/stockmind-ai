// Hardening after the E03 review:
// - app_user: the app role may only read it, and only the users with a
//   membership in the current organization;
// - organization: the app role can't create one;
// - document: the object version is pinned (storage_version), and the same
//   bytes are stored once per company (unique sha256).
//
// Users and organizations are created and changed through stockmind_support
// (withAdmin) until E04 adds signup and login. The login lookup (finding a
// user before app.org_id is known) will be a security-definer function in
// E04; app_user forces row-level security, so that function needs its own
// policy or a role that bypasses it.

import type { Kysely } from 'kysely';

import { asOwner, CURRENT_ORG } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
revoke insert, update, delete on app_user from stockmind_app;
alter table app_user enable row level security;
alter table app_user force row level security;
-- SELECT only: with no policy for INSERT, UPDATE or DELETE those are denied to
-- every role that doesn't bypass row-level security. A café owner or receiver
-- has only a company or location membership, so all three count.
create policy member_of_current_org on app_user for select using (
  exists (select from org_membership m where m.user_id = app_user.id and m.org_id = ${CURRENT_ORG})
  or exists (select from company_membership m where m.user_id = app_user.id and m.org_id = ${CURRENT_ORG})
  or exists (select from location_membership m where m.user_id = app_user.id and m.org_id = ${CURRENT_ORG})
);

revoke insert on organization from stockmind_app;

-- The S3 VersionId of the stored object; storeDocument writes it and
-- openDocument reads only that version, so a later put can't change what
-- users get. Null when no object was stored through storeDocument (rows
-- written by the import code and the demo seed, which don't upload bytes).
alter table document add column storage_version text;
alter table document add constraint document_company_sha256_uq unique (org_id, company_id, sha256);
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table document drop constraint document_company_sha256_uq;
alter table document drop column storage_version;

grant insert on organization to stockmind_app;

drop policy member_of_current_org on app_user;
alter table app_user no force row level security;
alter table app_user disable row level security;
grant insert, update, delete on app_user to stockmind_app;
`
  );
