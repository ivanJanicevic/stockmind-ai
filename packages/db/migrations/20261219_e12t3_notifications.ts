// Notifications (E12-T3): per-user preferences, web-push subscriptions and
// the organization scan of the daily digest.
//
// notification_preference: one row per user and organization (a user in two
// organizations sets each separately, like everything else they do there).
// No row = the defaults: approval requests by email at once, the daily
// digest on, web push off, Serbian. The check keeps approval requests on at
// least one email channel: "digest only" needs the digest. Web push doesn't
// count, because it only works on some devices (iOS: installed PWAs only).
//
// push_subscription: a browser's PushSubscription (endpoint and keys), per
// user and organization. Unique per endpoint in an organization: a browser
// that another user of the organization signs in on takes the subscription
// over. Nothing sends to it yet (the push seam in apps/worker/src/notify).
//
// Both are ordinary tenant tables: org_id, the tenant policy, the default
// DML grants of 0009.
//
// The exception, notification_org_ids(): the digest is one cron job for the
// whole installation, and pg-boss schedules carry no organization, so the job
// has to learn which organizations to fan out to. The app role can't list
// them: organization is filtered on app.org_id. The function returns the ids
// of every organization and nothing else (no names, no tenant rows); it is a
// security-definer function of stockmind_owner, executable only by
// stockmind_app. Because organization forces row-level security on its owner
// too, the function needs the one policy notification_scan: SELECT for
// stockmind_owner only (no login has that role; migrations run as it). Every
// per-organization job then runs in withTenant as usual. packages/db/test/
// rls-meta.test.ts lists the policy as an explicit exception.

import type { Kysely } from 'kysely';

import { asOwner, tenantTable } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
create table notification_preference (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organization (id),
  user_id uuid not null references app_user (id),
  locale text not null default 'sr-Latn' check (locale in ('sr-Latn', 'en')),
  -- immediate: an email for every approval request; digest: only in the daily digest.
  approval_email text not null default 'immediate' check (approval_email in ('immediate', 'digest')),
  digest_email boolean not null default true,
  push_enabled boolean not null default false,
  updated_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, user_id),
  check (approval_email = 'immediate' or digest_email)
);
${tenantTable('notification_preference')}

create table push_subscription (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organization (id),
  user_id uuid not null references app_user (id),
  endpoint text not null check (endpoint ~ '^https://'),
  p256dh text not null check (btrim(p256dh) <> ''),
  auth text not null check (btrim(auth) <> ''),
  user_agent text,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, endpoint)
);
create index push_subscription_user_idx on push_subscription (org_id, user_id);
${tenantTable('push_subscription')}

create policy notification_scan on organization for select to stockmind_owner using (true);
create function notification_org_ids() returns setof uuid
  language sql stable security definer set search_path = pg_catalog, public
  as $$ select id from public.organization order by id $$;
revoke all on function notification_org_ids() from public;
grant execute on function notification_org_ids() to stockmind_app;
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop function notification_org_ids();
drop policy notification_scan on organization;
drop table push_subscription;
drop table notification_preference;
`
  );
