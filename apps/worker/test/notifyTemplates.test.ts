// The notification emails (E12-T3) in both locales. No database.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { minor } from '../../../packages/domain/src/money.js';
import { approvalLink, approvalRequestEmail, approvalRequestPush, digestEmail, waitingCount, type PendingItem } from '../src/notify/templates.js';

const APP = 'https://app.stockmind.example/';
const ID = '6f1c2a10-1d2b-4c3d-8e4f-5a6b7c8d9e0f';

const item: PendingItem = {
  caseId: ID,
  company: 'Plava Šolja d.o.o.',
  supplier: 'Zrno Plus d.o.o.',
  invoiceNo: 'F-ZP-2026-01184',
  amount: minor(8902400n),
  dueDate: '2026-12-20',
};
const second: PendingItem = { caseId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', company: 'Plava Šolja d.o.o.', supplier: null, invoiceNo: null, amount: null, dueDate: null };

describe('approval request email', () => {
  test('Serbian: a count-only subject, the invoice in the body and the deep link', () => {
    const mail = approvalRequestEmail('sr-Latn', APP, item);
    assert.equal(mail.subject, '1 račun čeka vaše odobrenje');
    assert.match(mail.text, /Firma: Plava Šolja d\.o\.o\./);
    assert.match(mail.text, /Dobavljač: Zrno Plus d\.o\.o\./);
    assert.match(mail.text, /Račun: F-ZP-2026-01184/);
    assert.match(mail.text, /Iznos: 89\.024,00 RSD/);
    assert.match(mail.text, /Rok plaćanja: 20\.12\.2026\./);
    assert.ok(mail.text.includes(`https://app.stockmind.example/approvals?case=${ID}`));
    assert.ok(mail.text.includes('https://app.stockmind.example/settings/notifications'));
  });

  test('English', () => {
    const mail = approvalRequestEmail('en', APP, item);
    assert.equal(mail.subject, '1 invoice waits for your approval');
    assert.match(mail.text, /^Hello,/);
    assert.match(mail.text, /Supplier: Zrno Plus d\.o\.o\./);
    assert.match(mail.text, /Amount: 89\.024,00 RSD/);
    assert.match(mail.text, /Due: 20 Dec 2026/);
    assert.ok(mail.text.includes(`/approvals?case=${ID}`));
  });

  test('the subject never carries an amount or a supplier name', () => {
    for (const locale of ['sr-Latn', 'en'] as const) {
      const { subject } = approvalRequestEmail(locale, APP, item);
      assert.ok(!subject.includes('Zrno'), subject);
      assert.ok(!/\d{1,3}(\.\d{3})*,\d{2}/.test(subject), subject);
    }
  });

  test('missing fields are named, not left blank', () => {
    assert.match(approvalRequestEmail('sr-Latn', APP, second).text, /Dobavljač: nepoznat dobavljač\n {2}Rok plaćanja: nije naveden/);
    assert.match(approvalRequestEmail('en', APP, second).text, /Supplier: unknown supplier\n {2}Due: not given/);
  });
});

describe('daily digest email', () => {
  test('Serbian: the count in the subject, every invoice with its link', () => {
    const mail = digestEmail('sr-Latn', APP, [item, second]);
    assert.equal(mail.subject, 'Dnevni pregled: 2 računa čekaju vaše odobrenje');
    assert.match(mail.text, /Ovi računi čekaju vaše odobrenje:/);
    assert.ok(mail.text.includes(approvalLink(APP, item.caseId)));
    assert.ok(mail.text.includes(approvalLink(APP, second.caseId)));
    assert.ok(mail.text.indexOf(item.caseId) < mail.text.indexOf(second.caseId), 'in the given order');
  });

  test('English', () => {
    const mail = digestEmail('en', APP, [item, second]);
    assert.equal(mail.subject, 'Daily summary: 2 invoices wait for your approval');
    assert.match(mail.text, /These invoices wait for your approval:/);
    assert.equal(digestEmail('en', APP, [item]).subject, 'Daily summary: 1 invoice waits for your approval');
  });

  test('is never built for nothing', () => {
    assert.throws(() => digestEmail('sr-Latn', APP, []), /nothing is pending/);
  });
});

test('Serbian plural forms of the count', () => {
  assert.equal(waitingCount('sr-Latn', 1), '1 račun čeka vaše odobrenje');
  assert.equal(waitingCount('sr-Latn', 3), '3 računa čekaju vaše odobrenje');
  assert.equal(waitingCount('sr-Latn', 5), '5 računa čeka vaše odobrenje');
  assert.equal(waitingCount('sr-Latn', 11), '11 računa čeka vaše odobrenje');
  assert.equal(waitingCount('sr-Latn', 12), '12 računa čeka vaše odobrenje');
  assert.equal(waitingCount('sr-Latn', 21), '21 račun čeka vaše odobrenje');
  assert.equal(waitingCount('sr-Latn', 22), '22 računa čekaju vaše odobrenje');
});

test('the push message has the link and no amount or supplier', () => {
  const push = approvalRequestPush('sr-Latn', APP, ID);
  assert.deepEqual(push, { title: 'StockMind', body: '1 račun čeka vaše odobrenje', url: `https://app.stockmind.example/approvals?case=${ID}` });
});
