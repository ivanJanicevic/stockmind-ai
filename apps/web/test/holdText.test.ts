import { describe, expect, it } from 'vitest';

import { unsourcedFigures } from '../../../packages/domain/src/parsing';
import { LOCALES, messages, translate, type MessageKey } from '../src/i18n/i18n';
import { hasFigures, HOLD_KINDS, holdSentence, holdText, ownerActions, type CheckData } from '../src/owner/holdText';

// The plain sentences for held invoices (E12-T5): one per failed check, built
// only from the check's own name and detail (formats of
// packages/domain/src/ap.ts and apChecks.ts), in both locales.

const CHECKS: CheckData[] = [
  { name: 'quantity ZP-ESP-1000', detail: 'ZP-ESP-1000 Espresso zrno 1kg: invoiced 22, delivered 20 kg' },
  { name: 'not_delivered MD-KR-500', detail: 'MD-KR-500 Kroasan 500g: invoiced 12 kom but not on the delivery note' },
  { name: 'price OPT-CC-025', detail: 'OPT-CC-025 Coca-Cola 0,25l: invoiced 79,00, agreed 72,00 per kom (excl. VAT)' },
  { name: 'no_agreed_price OPT-SP-025', detail: 'OPT-SP-025 Sprite 0,25l: no agreed price in the purchase register' },
  { name: 'vat_rate OPT-CC-025', detail: 'OPT-CC-025 Coca-Cola 0,25l: invoiced VAT 10%, register 20%' },
  { name: 'line_total HS-JL-050', detail: 'HS-JL-050 Jabuka 0,5l: 24 × 95,00 + 20% VAT = 2.736,00, invoice says 2.763,00' },
  { name: 'expired MD-MB-1000', detail: 'MD-MB-1000 Mleko 1l: expired 2026-11-28, delivered 2026-12-01' },
  { name: 'bank_account', detail: 'invoice account 160-0000000123456-78, master 160-0000000654321-99' },
  { name: 'bank_account_changed', detail: 'account 160-0000000123456-78 is seen for the first time for Osvežavajuća pića d.o.o.' },
  { name: 'bank_account_changed', detail: 'account 160-0000000123456-78: supplier not in the master, so the account is unknown' },
  { name: 'known_supplier', detail: 'PIB 109876543 not in supplier master' },
  { name: 'note_reference', detail: 'invoice refers to OTP-2026-118, delivery note is OTP-2026-119' },
  { name: 'due_date', detail: 'issued 2026-12-10, due 2026-12-01' },
  { name: 'invoice_total', detail: 'lines 12.096,00 vs total to pay 12.960,00' },
  { name: 'duplicate_invoice', detail: 'invoice F-2026-0412 was already received from this supplier (1 earlier)' },
  { name: 'already_paid', detail: 'invoice F-2026-0412 is already in a paid batch (1 payment order)' },
  { name: 'recurring_amount', detail: 'amount 15.000,00, expected 12.000,00 ± 500,00 (zakup)' },
  { name: 'same_supplier', detail: 'invoice PIB 101234567, delivery note PIB 109876543' },
  { name: 'in_purchase_register', detail: 'F-2026-0412 not in the purchase register' },
  { name: 'delivery_date', detail: 'delivery note dated 2026-12-02, received 2026-12-01 in the purchase register' },
  { name: 'invoice_sources', detail: 'totalAmount 12.960,00 not found in the invoice' },
  { name: 'note_sources', detail: 'deliveryDate 2026-12-02 not found in the delivery note' },
];

const kind = (c: CheckData) => c.name.split(' ')[0]!;
const allowed = (c: CheckData) => `${c.name}\n${c.detail}`;

describe('hold sentences', () => {
  it('cover every check kind in both locales, with a generic sentence for kinds with figures', () => {
    for (const locale of LOCALES) {
      for (const k of HOLD_KINDS) {
        expect(messages[locale][`owner.hold.${k}` as MessageKey], `${locale} ${k}`).toBeTruthy();
        if (hasFigures(k)) expect(messages[locale][`owner.hold.${k}.generic` as MessageKey], `${locale} ${k}.generic`).toBeTruthy();
      }
    }
    expect(new Set(CHECKS.map(kind))).toEqual(new Set(HOLD_KINDS));
  });

  it('templates have no figures of their own', () => {
    for (const locale of LOCALES) {
      for (const [key, text] of Object.entries(messages[locale])) {
        if (key.startsWith('owner.hold.')) expect(text, `${locale} ${key}`).not.toMatch(/\d/);
      }
    }
  });

  it("never contain a figure that isn't in the check's own data", () => {
    for (const locale of LOCALES) {
      for (const c of CHECKS) {
        const sentence = holdSentence(c, locale);
        expect(sentence, `${locale} ${c.name}`).not.toMatch(/\{\w+\}/); // every placeholder filled
        expect(unsourcedFigures(sentence, allowed(c)), `${locale} ${c.name}: ${sentence}`).toEqual([]);
      }
    }
  });

  it('carry the figures of the detail, e.g. invoiced 22, delivered 20', () => {
    const [quantity, , price] = CHECKS;
    expect(holdSentence(quantity!, 'sr-Latn')).toBe(translate('sr-Latn', 'owner.hold.quantity', { product: 'Espresso zrno 1kg', invoiced: '22', delivered: '20', unit: 'kg' }));
    expect(holdSentence(quantity!, 'en')).toBe('Espresso zrno 1kg: invoiced quantity 22, delivered 20 kg.');
    expect(holdSentence(price!, 'en')).toBe('Coca-Cola 0,25l: the supplier charged 79,00 instead of the agreed 72,00 per kom (excl. VAT).');
    for (const c of CHECKS.filter((x) => hasFigures(kind(x)))) {
      expect(holdSentence(c, 'sr-Latn'), c.name).not.toBe(translate('sr-Latn', `owner.hold.${kind(c)}.generic` as MessageKey));
    }
  });

  it('fall back to the generic sentence, without figures, when a detail has another shape', () => {
    const odd: CheckData[] = [
      { name: 'quantity ZP-ESP-1000', detail: 'something else entirely: 999.999,00' },
      { name: 'price OPT-CC-025', detail: 'OPT-CC-025 Coca-Cola: charged 81,00 per box' },
      { name: 'quantity', detail: 'invoiced 22, delivered 20 kg' },
      { name: 'bank_account', detail: 'invoice account 160-0000000123456-78, no master record' },
    ];
    for (const locale of LOCALES) {
      for (const c of odd) {
        const sentence = holdSentence(c, locale);
        expect(sentence).toBe(translate(locale, `owner.hold.${kind(c)}.generic` as MessageKey));
        expect(unsourcedFigures(sentence, '')).toEqual([]);
      }
    }
  });

  it('an unknown check kind gets a sentence without its name or figures', () => {
    for (const locale of LOCALES) {
      expect(holdSentence({ name: 'new_check XY-1000', detail: 'value 1.234,00' }, locale)).toBe(translate(locale, 'owner.hold.other'));
    }
  });
});

describe('hold text', () => {
  const explanation = { text: 'Dobavljač je naplatio Coca-Colu više od dogovorene cene.' };
  const failedChecks = [CHECKS[2]!, CHECKS[0]!];

  it("Serbian: the agent's text when there is one", () => {
    expect(holdText({ explanation, failedChecks }, 'sr-Latn')).toEqual({ text: explanation.text, fromAgent: true });
  });

  it('without an explanation, or in English: the sentences', () => {
    for (const locale of LOCALES) {
      const sentences = failedChecks.map((c) => holdSentence(c, locale)).join(' ');
      expect(holdText({ explanation: null, failedChecks }, locale)).toEqual({ text: sentences, fromAgent: false });
    }
    expect(holdText({ explanation, failedChecks }, 'en')).toEqual({ text: failedChecks.map((c) => holdSentence(c, 'en')).join(' '), fromAgent: false });
    expect(holdText({ explanation: null, failedChecks: [] }, 'en').text).toBe(translate('en', 'owner.hold.none'));
  });
});

describe('owner actions', () => {
  it('never approve; a hint for account and delivery problems', () => {
    expect(ownerActions([CHECKS[2]!])).toEqual(['owner.case.action.none']);
    expect(ownerActions([CHECKS[7]!, CHECKS[0]!])).toEqual(['owner.case.action.none', 'owner.case.action.account', 'owner.case.action.receiving']);
  });
});
