// E12-T3: the notification preferences API. A member reads the defaults,
// saves their own preferences in the selected organization, can't switch
// approval requests off (approval_channel_required), and stores a browser's
// push subscription only when web push is configured. Needs Postgres
// (SKIP_WITHOUT_DB).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { withAdmin } from '../../../packages/db/src/tx.js';
import { createApp } from '../src/app.js';
import { createApiTest, RecordingMailer, seedOrg, seedUser, send, signInWithMagicLink, SKIP_WITHOUT_DB, testConfig, type ApiTest, type Jar, type OrgSeed } from './helpers.js';

const OWNER = 'vlasnik@notify.example';
const SUBSCRIPTION = { endpoint: 'https://push.example/send/abc', keys: { p256dh: 'BPublicKey', auth: 'secret' } };

describe('notification preferences API', { skip: SKIP_WITHOUT_DB }, () => {
  let api!: ApiTest;
  let org!: OrgSeed;
  let jar!: Jar;
  let userId!: string;
  const headers = () => ({ 'x-org-id': org.orgId });

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    api = await createApiTest();
    org = await seedOrg(api.t, 'N');
    userId = await seedUser(api.t, OWNER, 'Vlasnik', org, { scope: 'company', role: 'client_owner' });
    jar = await signInWithMagicLink(api, OWNER);
  });

  after(async () => {
    await api?.drop();
  });

  test('GET returns the defaults before anything is saved, and push is off without a VAPID key', async () => {
    const res = await send(api.app, '/api/notifications/preferences', { jar, headers: headers() });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { preferences: { locale: 'sr-Latn', approvalEmail: 'immediate', digestEmail: true, pushEnabled: false }, push: { publicKey: null } });
  });

  test('PUT saves the preferences, audited, and GET returns them', async () => {
    const preferences = { locale: 'en', approvalEmail: 'digest', digestEmail: true, pushEnabled: false };
    const res = await send(api.app, '/api/notifications/preferences', { method: 'PUT', jar, headers: headers(), body: preferences });
    assert.equal(res.status, 200, await res.clone().text());
    const again = await send(api.app, '/api/notifications/preferences', { jar, headers: headers() });
    assert.deepEqual(((await again.json()) as { preferences: unknown }).preferences, preferences);
    const audited = await withAdmin(api.t.admin, (trx) => trx.selectFrom('audit_log').select('action').where('actor_user_id', '=', userId).where('action', '=', 'notification_preference.update').execute());
    assert.equal(audited.length, 1);
  });

  test('approval requests can not be switched off: digest-only without the digest is 400 and changes nothing', async () => {
    const res = await send(api.app, '/api/notifications/preferences', { method: 'PUT', jar, headers: headers(), body: { locale: 'en', approvalEmail: 'digest', digestEmail: false, pushEnabled: true } });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, 'approval_channel_required');
    const again = await send(api.app, '/api/notifications/preferences', { jar, headers: headers() });
    assert.equal(((await again.json()) as { preferences: { digestEmail: boolean } }).preferences.digestEmail, true);
  });

  test('a malformed body is 400', async () => {
    const res = await send(api.app, '/api/notifications/preferences', { method: 'PUT', jar, headers: headers(), body: { locale: 'de' } });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, 'invalid_preferences');
  });

  test('a push subscription is refused while web push is not configured', async () => {
    const res = await send(api.app, '/api/notifications/push-subscriptions', { method: 'POST', jar, headers: headers(), body: SUBSCRIPTION });
    assert.equal(res.status, 409);
  });

  test('with a VAPID key: the key is served, a subscription is stored once per endpoint and removed', async () => {
    const { app } = createApp({ config: { ...testConfig, vapidPublicKey: 'BTestPublicKey' }, authDb: api.authDb, appDb: api.t.app, mailer: new RecordingMailer() });
    const got = await send(app, '/api/notifications/preferences', { jar, headers: headers() });
    assert.deepEqual(((await got.json()) as { push: unknown }).push, { publicKey: 'BTestPublicKey' });

    for (let i = 0; i < 2; i++) {
      const res = await send(app, '/api/notifications/push-subscriptions', { method: 'POST', jar, headers: headers(), body: SUBSCRIPTION });
      assert.equal(res.status, 201);
    }
    const rows = () => withAdmin(api.t.admin, (trx) => trx.selectFrom('push_subscription').select(['user_id', 'endpoint']).execute());
    assert.deepEqual(await rows(), [{ user_id: userId, endpoint: SUBSCRIPTION.endpoint }]);

    const bad = await send(app, '/api/notifications/push-subscriptions', { method: 'POST', jar, headers: headers(), body: { endpoint: 'http://insecure.example' } });
    assert.equal(bad.status, 400);

    const removed = await send(app, '/api/notifications/push-subscriptions', { method: 'DELETE', jar, headers: headers(), body: { endpoint: SUBSCRIPTION.endpoint } });
    assert.equal(removed.status, 200);
    assert.deepEqual(await rows(), []);
  });
});
