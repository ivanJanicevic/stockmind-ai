// The signed-in user's notification settings in the selected organization
// (X-Org-Id), E12-T3. Any member may read and change their own; nobody else's.
//
//   GET    /api/notifications/preferences          the stored preferences or the defaults,
//                                                   plus the web-push key (null: push is off)
//   PUT    /api/notifications/preferences          replaces them; 400 with the problems when
//                                                   invalid, e.g. approval_channel_required
//                                                   (approval requests can't be switched off)
//   POST   /api/notifications/push-subscriptions   stores this browser's PushSubscription
//   DELETE /api/notifications/push-subscriptions   removes it ({ endpoint })
//
// The worker's notification jobs (apps/worker/src/notify) read the same rows.

import { Hono } from 'hono';

import {
  parsePushSubscription,
  preferenceProblems,
  preferencesOf,
  removePushSubscription,
  savePreferences,
  savePushSubscription,
  type NotificationPreferences,
} from '../../../../packages/db/src/repositories/notifications.js';
import { authMiddleware, type ApiEnv, type MiddlewareDeps } from '../middleware.js';

export interface NotificationSettings {
  preferences: NotificationPreferences;
  push: { publicKey: string | null };
}

export function notificationRoutes(deps: MiddlewareDeps): Hono<ApiEnv> {
  const routes = new Hono<ApiEnv>();
  const tenant = authMiddleware(deps, { tenant: true });
  const publicKey = deps.config.vapidPublicKey ?? null;

  routes.get('/api/notifications/preferences', tenant, async (c) => {
    const tx = c.get('tx');
    if (!tx) return c.json({ error: 'org_required' }, 400);
    const settings: NotificationSettings = { preferences: await preferencesOf(tx, c.get('principal').user.id), push: { publicKey } };
    c.header('Cache-Control', 'no-store');
    return c.json(settings);
  });

  routes.put('/api/notifications/preferences', tenant, async (c) => {
    const tx = c.get('tx');
    if (!tx) return c.json({ error: 'org_required' }, 400);
    const body: unknown = await c.req.json().catch(() => null);
    const problems = preferenceProblems(body);
    if (problems.length) {
      const required = problems.some((p) => p.startsWith('approval_channel_required'));
      return c.json({ error: required ? 'approval_channel_required' : 'invalid_preferences', problems }, 400);
    }
    const b = body as NotificationPreferences;
    const saved = await savePreferences(tx, c.get('principal').user.id, { locale: b.locale, approvalEmail: b.approvalEmail, digestEmail: b.digestEmail, pushEnabled: b.pushEnabled });
    const settings: NotificationSettings = { preferences: saved, push: { publicKey } };
    return c.json(settings);
  });

  routes.post('/api/notifications/push-subscriptions', tenant, async (c) => {
    const tx = c.get('tx');
    if (!tx) return c.json({ error: 'org_required' }, 400);
    if (!publicKey) return c.json({ error: 'push_unavailable' }, 409);
    const keys = parsePushSubscription(await c.req.json().catch(() => null));
    if (!keys) return c.json({ error: 'invalid_subscription' }, 400);
    await savePushSubscription(tx, c.get('principal').user.id, keys, c.req.header('user-agent')?.slice(0, 512) ?? null);
    return c.json({ ok: true }, 201);
  });

  routes.delete('/api/notifications/push-subscriptions', tenant, async (c) => {
    const tx = c.get('tx');
    if (!tx) return c.json({ error: 'org_required' }, 400);
    const body = (await c.req.json().catch(() => null)) as { endpoint?: unknown } | null;
    if (typeof body?.endpoint !== 'string') return c.json({ error: 'invalid_subscription' }, 400);
    await removePushSubscription(tx, c.get('principal').user.id, body.endpoint);
    return c.json({ ok: true });
  });

  return routes;
}
