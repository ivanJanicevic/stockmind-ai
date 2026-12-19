// Invitations (E04-T3): the invitee's name, and the narrow path an invite
// link opens for the auth module.
//
// An invite link carries a random token; invitation stores only its sha256
// (token_hash). Before the invitee has an account or a session, nothing tells
// us the organization, so the tenant policy can't show the row. And with no
// open sign-up (E04-T1), the invitee must exist as an app_user before Google
// or a magic link can sign them in, but no login role may insert into
// app_user (0010, 20261219_e04t1_auth).
//
// So stockmind_auth gets policies keyed on the transaction-local
// app.invite_token_hash, which the API sets to the hash of the token in the
// link (apps/api/src/routes/invitations.ts):
// - invitation: read the one row with that token hash;
// - organization / company / location: read the names of the rows that
//   invitation points at (the landing page says what the invite is for);
// - app_user: insert a user (email and display name only) whose email is the
//   email of that invitation, and only while it is pending (not accepted,
//   not revoked, not expired).
// Without the token nothing is visible and no user can be created: holding
// a valid link is the only way in. The membership itself is written by the
// app role in withTenant (addMembership, audited), after the invitee signed
// in with the invited email.

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

const INVITE_TOKEN = `nullif(current_setting('app.invite_token_hash', true), '')`;

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table invitation add column name text check (name is null or btrim(name) <> '');

grant select on invitation to stockmind_auth;
create policy auth_invite_token on invitation for select to stockmind_auth using (token_hash = ${INVITE_TOKEN});

create policy auth_invite_token on organization for select to stockmind_auth using (
  exists (select from invitation i where i.token_hash = ${INVITE_TOKEN} and i.org_id = organization.id)
);
create policy auth_invite_token on company for select to stockmind_auth using (
  exists (select from invitation i where i.token_hash = ${INVITE_TOKEN} and i.org_id = company.org_id and i.company_id = company.id)
);
create policy auth_invite_token on location for select to stockmind_auth using (
  exists (select from invitation i where i.token_hash = ${INVITE_TOKEN} and i.org_id = location.org_id and i.location_id = location.id)
);

grant insert (email, display_name) on app_user to stockmind_auth;
create policy auth_invited_user on app_user for insert to stockmind_auth with check (
  exists (
    select from invitation i
    where i.token_hash = ${INVITE_TOKEN}
      and i.email = app_user.email
      and i.accepted_at is null
      and i.revoked_at is null
      and i.expires_at > now()
  )
);
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop policy auth_invited_user on app_user;
revoke insert on app_user from stockmind_auth;
drop policy auth_invite_token on location;
drop policy auth_invite_token on company;
drop policy auth_invite_token on organization;
drop policy auth_invite_token on invitation;
revoke select on invitation from stockmind_auth;
alter table invitation drop column name;
`
  );
