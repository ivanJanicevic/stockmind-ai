// Plain-language hold text for owners (E12-T5). A held invoice shows the
// explain_hold agent's text (E10-T5, Serbian only, already guarded by
// unsourcedFigures) when there is one; otherwise, and in English, one
// sentence per failed check built here from the check's own data.
//
// The sentences are deterministic: a translated template per check kind
// (owner.hold.<kind> in the message files, no figures of its own) filled
// only with text cut out of the check's detail, as matchInvoice wrote it
// (packages/domain/src/ap.ts, apChecks.ts). If a detail doesn't have the
// expected shape, the kind's generic sentence (no figures at all) is used, so
// a sentence can never contain a figure that isn't in the check.

import { translate, type Locale, type MessageKey, type MessageVars } from '../i18n/i18n';

export type CheckData = { name: string; detail: string };

type Rule = {
  line?: boolean; // a line check: "<kind> <code>", detail "<code> <product>: …"
  parse?: (rest: string) => MessageVars | null; // the detail's figures; absent: a sentence without any
};

const cut =
  (re: RegExp, names: string[]) =>
  (rest: string): MessageVars | null => {
    const m = re.exec(rest);
    return m ? Object.fromEntries(names.map((n, i) => [n, m[i + 1] ?? ''])) : null;
  };

// The detail formats of packages/domain/src/ap.ts and apChecks.ts.
const RULES: Record<string, Rule> = {
  quantity: { line: true, parse: cut(/^invoiced (\S+), delivered (\S+) (.+)$/, ['invoiced', 'delivered', 'unit']) },
  not_delivered: { line: true, parse: cut(/^invoiced (\S+) (.+) but not on the delivery note$/, ['invoiced', 'unit']) },
  price: { line: true, parse: cut(/^invoiced (\S+), agreed (\S+) per (.+) \(excl\. VAT\)$/, ['invoiced', 'agreed', 'unit']) },
  no_agreed_price: { line: true, parse: () => ({}) },
  vat_rate: { line: true, parse: cut(/^invoiced VAT (\S+)%, (?:register|price list) (\S+)%$/, ['invoiced', 'agreed']) },
  line_total: { line: true, parse: cut(/ = (\S+), invoice says (\S+)$/, ['expected', 'printed']) },
  expired: { line: true, parse: cut(/^expired (\S+), delivered (\S+)$/, ['expiry', 'delivered']) },
  bank_account: { parse: cut(/^invoice account (.+), master (.+)$/, ['invoice', 'master']) },
  bank_account_changed: { parse: cut(/^account (\S+?):? /, ['account']) },
  known_supplier: { parse: cut(/^PIB (\S+) not in supplier master$/, ['pib']) },
  note_reference: { parse: cut(/^invoice refers to (.+), delivery notes? (?:is|are) (.+)$/, ['invoiceRef', 'note']) },
  due_date: { parse: cut(/^issued (\S+), due (\S+)$/, ['issued', 'due']) },
  invoice_total: { parse: cut(/^lines (\S+) vs total to pay (\S+)$/, ['lines', 'total']) },
  duplicate_invoice: { parse: cut(/^invoice (.+) was already received from this supplier/, ['invoice']) },
  already_paid: { parse: cut(/^invoice (.+) is already in a paid batch/, ['invoice']) },
  recurring_amount: { parse: cut(/^amount (\S+), expected (\S+) ± /, ['amount', 'expected']) },
  same_supplier: {},
  in_purchase_register: {},
  delivery_date: {},
  invoice_sources: {},
  note_sources: {},
};

// Every check kind with a sentence; kinds with figures also have a generic one.
export const HOLD_KINDS = Object.keys(RULES);
export const hasFigures = (kind: string) => RULES[kind]?.parse !== undefined;

export const kindOf = (name: string) => name.split(' ')[0] ?? '';

// One sentence for one failed check.
export function holdSentence(check: CheckData, locale: Locale): string {
  const kind = kindOf(check.name);
  const rule = RULES[kind];
  if (!rule) return translate(locale, 'owner.hold.other');
  const generic = () => translate(locale, `owner.hold.${kind}${rule.parse ? '.generic' : ''}` as MessageKey);
  if (!rule.parse) return generic();

  let rest = check.detail;
  const vars: MessageVars = {};
  if (rule.line) {
    // "<code> <product>: …"; the product name is the owner's word for the line.
    const code = check.name.slice(kind.length + 1);
    const colon = rest.indexOf(': ', code.length);
    if (!code || !rest.startsWith(`${code} `) || colon < 0) return generic();
    vars.product = rest.slice(code.length + 1, colon);
    rest = rest.slice(colon + 2);
  }
  const figures = rule.parse(rest);
  if (!figures) return generic();
  return translate(locale, `owner.hold.${kind}` as MessageKey, { ...vars, ...figures });
}

// What the owner reads about a held case: the agent's Serbian text in
// Serbian; otherwise (no agent text, or English) the sentences.
export function holdText(c: { explanation: { text: string } | null; failedChecks: readonly CheckData[] }, locale: Locale): { text: string; fromAgent: boolean } {
  if (c.explanation && locale === 'sr-Latn') return { text: c.explanation.text, fromAgent: true };
  const sentences = c.failedChecks.map((check) => holdSentence(check, locale));
  return { text: sentences.length ? sentences.join(' ') : translate(locale, 'owner.hold.none'), fromAgent: false };
}

// What the owner can do about it: never approve (code held it, the
// bookkeeper resolves it), plus a hint for account and delivery problems.
const ACCOUNT = ['bank_account', 'bank_account_changed'];
const RECEIVING = ['quantity', 'not_delivered', 'expired', 'delivery_date', 'note_reference'];

export function ownerActions(checks: readonly CheckData[]): MessageKey[] {
  const kinds = new Set(checks.map((c) => kindOf(c.name)));
  const actions: MessageKey[] = ['owner.case.action.none'];
  if (ACCOUNT.some((k) => kinds.has(k))) actions.push('owner.case.action.account');
  if (RECEIVING.some((k) => kinds.has(k))) actions.push('owner.case.action.receiving');
  return actions;
}
