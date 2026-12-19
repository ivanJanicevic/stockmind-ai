// E12-T3 acceptance: approval notifications and the daily digest on the
// seeded demo tenant, with a recording Mailer. The worker matches and decides
// the demo's cases (F-ZP-2026-01184 needs approval, F-MD-2026-55302 ready,
// five held); the demo owner is the one approver at first. Needs Postgres
// (SKIP_WITHOUT_DB).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { sql } from 'kysely';

import { DEFAULT_POLICY } from '../../../packages/domain/src/ap.js';
import type { MailMessage, Mailer } from '../../../packages/integrations/src/mailer.js';
import { savePreferences, type NotificationPreferences } from '../../../packages/db/src/repositories/notifications.js';
import { updateCompanyPolicy } from '../../../packages/db/src/repositories/policy.js';
import { withAdmin, withTenant, type Tx } from '../../../packages/db/src/tx.js';
import { seedDemo, type DemoTenant } from '../../../scripts/seed-demo.js';
import { matchCase, newMatchRun } from '../src/ap/cases.js';
import { approvalRecorded, policyChanged } from '../src/ap/events.js';
import { startBoss, stopBoss } from '../src/boss.js';
import { JOBS, startWorker } from '../src/index.js';
import { approvalRequestedJob, digestScan } from '../src/notify/jobs.js';
import { configureNotifications } from '../src/notify/seams.js';
import { createBossDatabase, SKIP_WITHOUT_DB, waitFor, type BossDatabase } from './helpers.js';

const NEEDS_APPROVAL = 'F-ZP-2026-01184';
const READY = 'F-MD-2026-55302';
const DECIDED = ['held', 'needs_approval', 'ready', 'approved'];
const APP = 'https://app.stockmind.example';
const OWNER = 'vlasnik@plavasolja.example';
const OPTS = { skip: SKIP_WITHOUT_DB, timeout: 300_000 };

class RecordingMailer implements Mailer {
  messages: MailMessage[] = [];
  async send(message: MailMessage): Promise<void> {
    this.messages.push(message);
  }
  to(address: string): MailMessage[] {
    return this.messages.filter((m) => m.to === address);
  }
}

const prefs = (p: Partial<NotificationPreferences>): NotificationPreferences => ({ locale: 'sr-Latn', approvalEmail: 'immediate', digestEmail: true, pushEnabled: false, ...p });

describe('notifications', OPTS, () => {
  let t!: BossDatabase;
  let demo!: DemoTenant;
  const mailer = new RecordingMailer();
  const tenant = <T>(fn: (trx: Tx) => Promise<T>) => withTenant(t.app, demo.orgId, fn);
  const caseId = async (invoiceNo: string) => (await tenant((trx) => trx.selectFrom('ap_case').select('id').where('invoice_no', '=', invoiceNo).executeTakeFirstOrThrow())).id;
  // Every notification job has finished (each one is sent in the transaction
  // of the job before it, so the chain is never empty halfway).
  const notified = () =>
    waitFor('the notification jobs', async () => {
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from pgboss.job
         where name like 'notify.%' and name not like '%.dead' and state::text in ('created', 'retry', 'active')`.execute(t.admin);
      return rows[0]?.n === 0;
    });
  // Another approver of the demo company, with their preferences.
  const addApprover = async (email: string, p: NotificationPreferences) => {
    const userId = await withAdmin(t.admin, async (trx) => (await trx.insertInto('app_user').values({ email, display_name: email }).returning('id').executeTakeFirstOrThrow()).id);
    await tenant(async (trx) => {
      await trx.insertInto('company_membership').values({ org_id: demo.orgId, company_id: demo.companyId, user_id: userId, role: 'client_approver' }).execute();
      await savePreferences(trx, userId, p);
    });
    return userId;
  };

  before(async () => {
    if (SKIP_WITHOUT_DB) return;
    t = await createBossDatabase();
    demo = await seedDemo(t.app, t.admin); // with readings: the cases wait in matching
    configureNotifications({ mailer, appUrl: APP });
    await startBoss({ connectionString: t.appUrl, schedule: false });
    await startWorker(t.app, JOBS, { pollingIntervalSeconds: 0.5 });
    await tenant(async (trx) => {
      for (const id of demo.caseIds.values()) await matchCase.send(trx, newMatchRun(demo.orgId, id, 1));
    });
    await waitFor('every case to be decided', async () => {
      const states = await tenant((trx) => trx.selectFrom('ap_case').select('state').execute());
      return states.every((c) => DECIDED.includes(c.state));
    });
    await notified();
  });

  after(async () => {
    if (SKIP_WITHOUT_DB) return;
    await stopBoss();
    await t?.drop();
  });

  test('a needs_approval decision sends one email to the approver, with a count-only subject and the deep link', async () => {
    const id = await caseId(NEEDS_APPROVAL);
    assert.equal(mailer.messages.length, 1, mailer.messages.map((m) => `${m.to}: ${m.subject}`).join('\n'));
    const [mail] = mailer.to(OWNER);
    assert.ok(mail);
    assert.equal(mail.subject, '1 račun čeka vaše odobrenje');
    assert.ok(mail.text.includes(`${APP}/approvals?case=${id}`));
    assert.ok(mail.text.includes(NEEDS_APPROVAL));
  });

  test('no second email for the same case version; immediate vs digest is respected', async () => {
    // Approver 2 wants approval requests only in the digest, approver 3 at
    // once but no digest.
    await addApprover('odobrava.dnevno@plavasolja.example', prefs({ approvalEmail: 'digest', locale: 'en' }));
    await addApprover('odobrava.odmah@plavasolja.example', prefs({ digestEmail: false }));
    const before = mailer.messages.length;

    // Every invoice now needs approval: F-ZP-2026-01184 is decided again at
    // the same version, F-MD-2026-55302 newly needs approval.
    await tenant(async (trx) => {
      const changed = await updateCompanyPolicy(trx, demo.companyId, { ...DEFAULT_POLICY, approvalBelowLimit: true }, { userId: demo.ownerId });
      await policyChanged(trx, { orgId: demo.orgId, companyId: demo.companyId, policyVersion: changed.version });
    });
    await waitFor('every case to be decided again', async () => {
      const n = await tenant(async (trx) => (await sql<{ n: number }>`select count(*)::int as n from decision_log`.execute(trx)).rows[0]?.n ?? 0);
      return n === 2 * demo.caseIds.size;
    });
    // And a stray duplicate of the first request.
    const first = await caseId(NEEDS_APPROVAL);
    await tenant((trx) => approvalRequestedJob.send(trx, { orgId: demo.orgId, caseId: first, version: 1 }));
    await notified();

    const sent = mailer.messages.slice(before);
    const ready = await caseId(READY);
    assert.deepEqual(sent.map((m) => m.to).sort(), [OWNER, 'odobrava.odmah@plavasolja.example'].sort());
    for (const m of sent) {
      assert.ok(m.text.includes(`/approvals?case=${ready}`), 'only the newly waiting invoice');
      assert.ok(!m.text.includes(`/approvals?case=${first}`));
    }
  });

  test('the digest lists every waiting invoice for each approver who wants it, once a day', async () => {
    const before = mailer.messages.length;
    await digestScan(t.app, '2026-12-19');
    await notified();
    const digests = mailer.messages.slice(before);
    assert.deepEqual(digests.map((m) => m.to).sort(), [OWNER, 'odobrava.dnevno@plavasolja.example'].sort());

    const [owner] = digests.filter((m) => m.to === OWNER);
    assert.ok(owner);
    assert.equal(owner.subject, 'Dnevni pregled: 2 računa čekaju vaše odobrenje');
    for (const invoiceNo of [NEEDS_APPROVAL, READY]) {
      assert.ok(owner.text.includes(invoiceNo), invoiceNo);
      assert.ok(owner.text.includes(`${APP}/approvals?case=${await caseId(invoiceNo)}`));
    }
    assert.ok(!owner.text.includes('F-MD-2026-55271'), 'a held invoice is not in the digest');
    const [english] = digests.filter((m) => m.to === 'odobrava.dnevno@plavasolja.example');
    assert.equal(english?.subject, 'Daily summary: 2 invoices wait for your approval');

    // The same day again: nothing new.
    await digestScan(t.app, '2026-12-19');
    await notified();
    assert.equal(mailer.messages.length, before + 2);
  });

  test('a user who opted out of the digest gets none', async () => {
    await tenant((trx) => savePreferences(trx, demo.ownerId, prefs({ digestEmail: false })));
    const before = mailer.messages.length;
    await digestScan(t.app, '2026-12-20');
    await notified();
    assert.deepEqual(
      mailer.messages.slice(before).map((m) => m.to),
      ['odobrava.dnevno@plavasolja.example']
    );
  });

  test('no digest when nothing is pending', async () => {
    // The owner approves both waiting invoices.
    const waiting = await tenant((trx) => trx.selectFrom('ap_case').select(['id', 'version', 'amount']).where('state', '=', 'needs_approval').execute());
    assert.equal(waiting.length, 2);
    await tenant(async (trx) => {
      for (const c of waiting) {
        const a = await trx
          .insertInto('approval')
          .values({ org_id: demo.orgId, case_id: c.id, case_version: c.version, decision: 'approved', user_id: demo.ownerId, amount: c.amount! })
          .returning('id')
          .executeTakeFirstOrThrow();
        await approvalRecorded(trx, { orgId: demo.orgId, approvalId: a.id });
      }
    });
    await waitFor('both invoices to be approved', async () => {
      const states = await tenant((trx) => trx.selectFrom('ap_case').select('state').where('id', 'in', waiting.map((c) => c.id)).execute());
      return states.every((c) => c.state === 'approved');
    });
    const before = mailer.messages.length;
    await digestScan(t.app, '2026-12-21');
    await notified();
    assert.equal(mailer.messages.length, before);
  });
});
