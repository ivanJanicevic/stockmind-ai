// Notification preferences and web-push subscriptions (E12-T3), per user and
// organization (the transaction's tenant). The API reads and writes them for
// the signed-in user; the notification jobs (apps/worker/src/notify) read
// them before every send.
//
//   preferencesOf        the stored row, or the defaults when there is none;
//   savePreferences      validates and upserts; audited notification_preference.update;
//   savePushSubscription / removePushSubscription
//                        a browser's PushSubscription; one row per endpoint.
//
// Approval requests can't be switched off: "digest only" needs the digest
// (preferenceProblems, and the table's check constraint).

import { sql } from 'kysely';

import { audit } from '../audit.js';
import type { ApprovalEmail, NotificationLocale } from '../schema.js';
import type { Tx } from '../tx.js';

const CURRENT_ORG = sql<string>`nullif(current_setting('app.org_id', true), '')::uuid`;

export interface NotificationPreferences {
  locale: NotificationLocale;
  approvalEmail: ApprovalEmail; // immediate: one email per approval request; digest: only in the daily digest
  digestEmail: boolean; // the daily digest while anything waits for the user
  pushEnabled: boolean; // web push for approval requests, on the user's subscribed browsers
}

export const DEFAULT_PREFERENCES: NotificationPreferences = { locale: 'sr-Latn', approvalEmail: 'immediate', digestEmail: true, pushEnabled: false };

const LOCALES: readonly string[] = ['sr-Latn', 'en'];
const APPROVAL_EMAIL: readonly string[] = ['immediate', 'digest'];

// What is wrong with a request body; [] = valid.
export function preferenceProblems(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return ['body: expected an object'];
  const v = value as Record<string, unknown>;
  const problems: string[] = [];
  if (!LOCALES.includes(v.locale as string)) problems.push('locale: sr-Latn or en');
  if (!APPROVAL_EMAIL.includes(v.approvalEmail as string)) problems.push('approvalEmail: immediate or digest');
  if (typeof v.digestEmail !== 'boolean') problems.push('digestEmail: a boolean');
  if (typeof v.pushEnabled !== 'boolean') problems.push('pushEnabled: a boolean');
  if (v.approvalEmail === 'digest' && v.digestEmail === false) problems.push('approval_channel_required: approval requests only in the digest need the digest');
  return problems;
}

export async function preferencesOf(trx: Tx, userId: string): Promise<NotificationPreferences> {
  const row = await trx.selectFrom('notification_preference').select(['locale', 'approval_email', 'digest_email', 'push_enabled']).where('user_id', '=', userId).executeTakeFirst();
  if (!row) return { ...DEFAULT_PREFERENCES };
  return { locale: row.locale, approvalEmail: row.approval_email, digestEmail: row.digest_email, pushEnabled: row.push_enabled };
}

// Throws on invalid preferences (check preferenceProblems first for a 400).
export async function savePreferences(trx: Tx, userId: string, prefs: NotificationPreferences): Promise<NotificationPreferences> {
  const problems = preferenceProblems(prefs);
  if (problems.length) throw new Error(`notification preferences: ${problems.join('; ')}`);
  const before = await preferencesOf(trx, userId);
  const values = { locale: prefs.locale, approval_email: prefs.approvalEmail, digest_email: prefs.digestEmail, push_enabled: prefs.pushEnabled };
  const row = await trx
    .insertInto('notification_preference')
    .values({ org_id: CURRENT_ORG, user_id: userId, ...values })
    .onConflict((oc) => oc.columns(['org_id', 'user_id']).doUpdateSet({ ...values, updated_at: sql<Date>`now()` }))
    .returning('id')
    .executeTakeFirstOrThrow();
  const after = { locale: prefs.locale, approvalEmail: prefs.approvalEmail, digestEmail: prefs.digestEmail, pushEnabled: prefs.pushEnabled };
  await audit(trx, { actor: { userId }, action: 'notification_preference.update', entity: 'notification_preference', id: row.id, before: { ...before }, after });
  return after;
}

export interface PushKeys {
  endpoint: string;
  p256dh: string;
  auth: string;
}

// The body of POST /api/notifications/push-subscriptions: a browser's
// PushSubscription.toJSON(). null when it isn't one.
export function parsePushSubscription(value: unknown): PushKeys | null {
  const v = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  const endpoint = v?.endpoint;
  const p256dh = v?.keys?.p256dh;
  const auth = v?.keys?.auth;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://') || endpoint.length > 2048) return null;
  if (typeof p256dh !== 'string' || !p256dh.trim() || typeof auth !== 'string' || !auth.trim()) return null;
  return { endpoint, p256dh, auth };
}

export async function savePushSubscription(trx: Tx, userId: string, keys: PushKeys, userAgent: string | null): Promise<void> {
  await trx
    .insertInto('push_subscription')
    .values({ org_id: CURRENT_ORG, user_id: userId, endpoint: keys.endpoint, p256dh: keys.p256dh, auth: keys.auth, user_agent: userAgent })
    .onConflict((oc) => oc.columns(['org_id', 'endpoint']).doUpdateSet({ user_id: userId, p256dh: keys.p256dh, auth: keys.auth, user_agent: userAgent }))
    .execute();
}

// Only the user's own subscription.
export async function removePushSubscription(trx: Tx, userId: string, endpoint: string): Promise<void> {
  await trx.deleteFrom('push_subscription').where('user_id', '=', userId).where('endpoint', '=', endpoint).execute();
}
