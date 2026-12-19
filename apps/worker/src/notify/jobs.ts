// The notification jobs (E12-T3). Notifications go only to our own users
// (company owners and approvers), never to suppliers.
//
//   case.decide (needs_approval) ─► notify.approval_requested   key case:version
//        └─► one notify.email per approver                     key approval:case:version:user
//        └─► one notify.push per approver, only with a PushSender (seams.ts)
//   cron notify.daily-digest (08:00 Belgrade) ─► notify.digest.org per organization   key day
//        └─► one notify.email per approver                     key digest:day:user
//
// Idempotency: every job claims its key in processed_job (run.ts) in the
// transaction that sends, so a case version notifies each approver once, a
// re-decision at the same version (a policy change re-matches it) sends
// nothing new, and a retry after a committed attempt does nothing. The email
// is sent inside that transaction, last: a failed send rolls the claim back
// and the job retries. The one window left is a crash after the SMTP server
// accepted the message and before the commit; the retry then sends it again
// (at least once; exactly once would need the provider's idempotency key).
//
// Preferences (packages/db/src/repositories/notifications.ts) are read by
// the sending job, right before it sends, so a change made after the fan-out
// still counts:
//   approvalEmail 'immediate'  an email per approval request;
//                 'digest'     approval requests only in the daily digest;
//   digestEmail   false        no digest (then approval requests are immediate);
//   pushEnabled                web push for approval requests (seam only).
// Every sending job also checks that the case still needs this user's
// approval: a case approved, held or re-read in the meantime sends nothing.

import { sql } from 'kysely';

import type { CompanyRole } from '../../../../packages/domain/src/access.js';
import { BUSINESS_TIME_ZONE, belgradeLocal } from '../../../../packages/domain/src/dates.js';
import { recordEvent } from '../../../../packages/db/src/audit.js';
import type { Db } from '../../../../packages/db/src/client.js';
import { preferencesOf } from '../../../../packages/db/src/repositories/notifications.js';
import { companyPolicy } from '../../../../packages/db/src/repositories/policy.js';
import { withTenant, type Tx } from '../../../../packages/db/src/tx.js';
import { defineJob, type AnyJob, type Retry } from '../defineJob.js';
import { currentAppUrl, currentMailer, currentPush } from './seams.js';
import { approvalRequestEmail, approvalRequestPush, digestEmail, type Email, type PendingItem } from './templates.js';

const RETRY: Retry = { limit: 5, backoff: { delaySeconds: 30, maxSeconds: 900 } };

// The company roles that may approve (access.ts: approval.decide).
export const APPROVER_ROLES: CompanyRole[] = ['client_owner', 'client_approver'];

// ── payloads ───────────────────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

type Data = Record<string, unknown>;

function record(data: unknown, job: string): Data {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new TypeError(`${job}: the payload is not an object`);
  return data as Data;
}

function id(d: Data, key: string, job: string): string {
  const v = d[key];
  if (typeof v !== 'string' || !UUID.test(v)) throw new TypeError(`${job}: ${key} must be an id`);
  return v;
}

function version(d: Data, job: string): number {
  const v = d.version;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new TypeError(`${job}: version must be a positive integer`);
  return v;
}

function day(d: Data, job: string): string {
  const v = d.day;
  if (typeof v !== 'string' || !DAY.test(v)) throw new TypeError(`${job}: day must be YYYY-MM-DD`);
  return v;
}

export interface CaseVersionPayload {
  orgId: string;
  caseId: string;
  version: number;
}

export interface DigestOrgPayload {
  orgId: string;
  day: string; // the Belgrade day of the digest
}

export type EmailPayload =
  | { orgId: string; userId: string; kind: 'approval'; caseId: string; version: number }
  | { orgId: string; userId: string; kind: 'digest'; day: string };

export interface PushPayload {
  orgId: string;
  userId: string;
  caseId: string;
  version: number;
}

export function parseCaseVersion(data: unknown): CaseVersionPayload {
  const d = record(data, 'notify.approval_requested');
  return { orgId: id(d, 'orgId', 'notify.approval_requested'), caseId: id(d, 'caseId', 'notify.approval_requested'), version: version(d, 'notify.approval_requested') };
}

export function parseDigestOrg(data: unknown): DigestOrgPayload {
  const d = record(data, 'notify.digest.org');
  return { orgId: id(d, 'orgId', 'notify.digest.org'), day: day(d, 'notify.digest.org') };
}

export function parseEmail(data: unknown): EmailPayload {
  const job = 'notify.email';
  const d = record(data, job);
  const base = { orgId: id(d, 'orgId', job), userId: id(d, 'userId', job) };
  if (d.kind === 'approval') return { ...base, kind: 'approval', caseId: id(d, 'caseId', job), version: version(d, job) };
  if (d.kind === 'digest') return { ...base, kind: 'digest', day: day(d, job) };
  throw new TypeError(`${job}: kind must be approval or digest`);
}

export function parsePush(data: unknown): PushPayload {
  const job = 'notify.push';
  const d = record(data, job);
  return { orgId: id(d, 'orgId', job), userId: id(d, 'userId', job), caseId: id(d, 'caseId', job), version: version(d, job) };
}

// ── recipients and what waits for them ─────────────────────────────────────

// The users who may approve the company's invoices: its owners and approvers,
// only the policy's named approvers when it names any, never a disabled user.
export async function approversOf(trx: Tx, companyId: string): Promise<string[]> {
  const policy = await companyPolicy(trx, companyId);
  if (!policy) return [];
  const rows = await trx
    .selectFrom('company_membership as m')
    .innerJoin('app_user as u', 'u.id', 'm.user_id')
    .select('m.user_id')
    .where('m.company_id', '=', companyId)
    .where('m.role', 'in', APPROVER_ROLES)
    .where('u.disabled_at', 'is', null)
    .orderBy('m.user_id')
    .execute();
  const named = policy.policy.approvers;
  return rows.map((r) => r.user_id).filter((u) => named.length === 0 || named.includes(u));
}

// The needs_approval cases waiting for the user, by due date (undated last);
// `only` narrows to one case version (the approval request).
export async function pendingFor(trx: Tx, userId: string, only?: { caseId: string; version: number }): Promise<PendingItem[]> {
  const memberships = await trx.selectFrom('company_membership').select('company_id').where('user_id', '=', userId).where('role', 'in', APPROVER_ROLES).execute();
  const companies: string[] = [];
  for (const m of memberships) if ((await approversOf(trx, m.company_id)).includes(userId)) companies.push(m.company_id);
  if (companies.length === 0) return [];
  const rows = await trx
    .selectFrom('ap_case as c')
    .innerJoin('company as co', (j) => j.onRef('co.org_id', '=', 'c.org_id').onRef('co.id', '=', 'c.company_id'))
    .leftJoin('supplier as s', (j) => j.onRef('s.org_id', '=', 'c.org_id').onRef('s.id', '=', 'c.supplier_id'))
    .select(['c.id', 'c.invoice_no', 'c.amount', 'c.due_date', 'co.name as company', 's.name as supplier'])
    .where('c.company_id', 'in', companies)
    .where('c.state', '=', 'needs_approval')
    .$if(only !== undefined, (q) => q.where('c.id', '=', only!.caseId).where('c.version', '=', only!.version))
    .orderBy(sql`c.due_date nulls last`)
    .orderBy('c.case_ref')
    .orderBy('c.id')
    .execute();
  return rows.map((r) => ({ caseId: r.id, company: r.company, supplier: r.supplier, invoiceNo: r.invoice_no, amount: r.amount, dueDate: r.due_date }));
}

// ── jobs ───────────────────────────────────────────────────────────────────

// One email to one user. Sent last in the transaction (see the top).
export const notifyEmailJob = defineJob<EmailPayload>({
  name: 'notify.email',
  parse: parseEmail,
  key: (p) => (p.kind === 'approval' ? `approval:${p.caseId}:${p.version}:${p.userId}` : `digest:${p.day}:${p.userId}`),
  retry: RETRY,
  expireInSeconds: 120,
  deadLetter: 'notify.email.dead',
  handler: async (trx, p) => {
    const user = await trx.selectFrom('app_user').select(['email', 'disabled_at']).where('id', '=', p.userId).executeTakeFirst();
    if (!user || user.disabled_at) return;
    const prefs = await preferencesOf(trx, p.userId);
    const appUrl = currentAppUrl();
    let email: Email;
    if (p.kind === 'approval') {
      if (prefs.approvalEmail !== 'immediate') return; // it comes in the digest
      const [item] = await pendingFor(trx, p.userId, { caseId: p.caseId, version: p.version });
      if (!item) return; // decided, changed or no longer this user's to approve
      email = approvalRequestEmail(prefs.locale, appUrl, item);
    } else {
      if (!prefs.digestEmail) return;
      const items = await pendingFor(trx, p.userId);
      if (items.length === 0) return; // no digest when nothing is pending
      email = digestEmail(prefs.locale, appUrl, items);
    }
    await recordEvent(trx, 'notification.sent', { entity: 'app_user', id: p.userId }, { channel: 'email', kind: p.kind, ...(p.kind === 'approval' ? { caseId: p.caseId, version: p.version } : { day: p.day }) });
    await currentMailer().send({ to: user.email, ...email });
  },
});

// One approval request to one user's subscribed browsers. Sent only when a
// PushSender is configured (seams.ts); none is yet.
export const notifyPushJob = defineJob<PushPayload>({
  name: 'notify.push',
  parse: parsePush,
  key: (p) => `${p.caseId}:${p.version}:${p.userId}`,
  retry: RETRY,
  expireInSeconds: 120,
  deadLetter: 'notify.push.dead',
  handler: async (trx, p) => {
    const sender = currentPush();
    if (!sender) return;
    const prefs = await preferencesOf(trx, p.userId);
    if (!prefs.pushEnabled) return;
    const [item] = await pendingFor(trx, p.userId, { caseId: p.caseId, version: p.version });
    if (!item) return;
    const targets = await trx.selectFrom('push_subscription').select(['id', 'endpoint', 'p256dh', 'auth']).where('user_id', '=', p.userId).orderBy('id').execute();
    const message = approvalRequestPush(prefs.locale, currentAppUrl(), p.caseId);
    for (const t of targets) {
      if ((await sender.send(t, message)) === 'gone') await trx.deleteFrom('push_subscription').where('id', '=', t.id).execute();
    }
  },
});

// A case version needs approval: one email (and push) job per approver.
export const approvalRequestedJob = defineJob<CaseVersionPayload>({
  name: 'notify.approval_requested',
  parse: parseCaseVersion,
  key: (p) => `${p.caseId}:${p.version}`,
  retry: RETRY,
  expireInSeconds: 60,
  deadLetter: 'notify.approval_requested.dead',
  handler: async (trx, p) => {
    const c = await trx.selectFrom('ap_case').select(['id', 'company_id', 'state', 'version']).where('id', '=', p.caseId).executeTakeFirst();
    if (!c || c.version !== p.version || c.state !== 'needs_approval') return;
    const push = currentPush() !== null;
    for (const userId of await approversOf(trx, c.company_id)) {
      await notifyEmailJob.send(trx, { orgId: p.orgId, userId, kind: 'approval', caseId: c.id, version: c.version });
      if (push) await notifyPushJob.send(trx, { orgId: p.orgId, userId, caseId: c.id, version: c.version });
    }
  },
});

// One organization's digest for the day: a digest job per approver, when
// any case of the organization waits for approval.
export const digestOrgJob = defineJob<DigestOrgPayload>({
  name: 'notify.digest.org',
  parse: parseDigestOrg,
  key: (p) => p.day,
  retry: RETRY,
  expireInSeconds: 120,
  deadLetter: 'notify.digest.org.dead',
  handler: async (trx, p) => {
    const waiting = await trx.selectFrom('ap_case').select('id').where('state', '=', 'needs_approval').limit(1).executeTakeFirst();
    if (!waiting) return;
    const users = await trx.selectFrom('company_membership').select('user_id').distinct().where('role', 'in', APPROVER_ROLES).orderBy('user_id').execute();
    for (const u of users) await notifyEmailJob.send(trx, { orgId: p.orgId, userId: u.user_id, kind: 'digest', day: p.day });
  },
});

// The daily digest's schedule (index.ts SCHEDULES): 08:00 Belgrade time.
export const DIGEST_SCHEDULE = { name: 'notify.daily-digest', cron: '0 8 * * *', tz: BUSINESS_TIME_ZONE } as const;

// The scheduled run: one notify.digest.org per organization, each sent in
// that organization's tenant. The organizations come from
// notification_org_ids() (migrations/20261219_e12t3_notifications.ts: ids
// only), because the app role can't list them. Returns the job ids.
export async function digestScan(db: Db, digestDay: string = belgradeLocal(new Date()).date): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`select notification_org_ids() as id`.execute(db);
  const ids: string[] = [];
  for (const { id: orgId } of rows) ids.push(await withTenant(db, orgId, (trx) => digestOrgJob.send(trx, { orgId, day: digestDay })));
  return ids;
}

// The cron queue. Its job has no organization, so it isn't a defineJob: it
// only fans out (digestScan), and the per-organization jobs are idempotent
// per day, so a repeated run sends nothing twice.
const DIGEST_DEAD = `${DIGEST_SCHEDULE.name}.dead`;
export const digestCronJob: AnyJob = {
  name: DIGEST_SCHEDULE.name,
  deadLetter: DIGEST_DEAD,
  async send() {
    throw new Error(`${DIGEST_SCHEDULE.name} is only scheduled (boss.schedule), never sent`);
  },
  async createQueues(boss) {
    await boss.createQueue(DIGEST_DEAD);
    await boss.createQueue(DIGEST_SCHEDULE.name, { deadLetter: DIGEST_DEAD, expireInSeconds: 600, retryLimit: 3, retryBackoff: true, retryDelay: 60, retryDelayMax: 600 });
  },
  async process(db) {
    await digestScan(db);
  },
};

export const NOTIFY_JOBS: readonly AnyJob[] = [approvalRequestedJob, notifyEmailJob, notifyPushJob, digestOrgJob, digestCronJob];
