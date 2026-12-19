// The notification emails (E12-T3), in Serbian (Latin script) and English.
// Pure functions: the jobs (jobs.ts) load the data, these only format it.
//
// Privacy on shared screens: subjects and push messages carry only a count,
// never an amount or a supplier name. The body names the invoice and links
// straight to its approval card (/approvals?case=<id>). The figures in the
// body are ap_case's (the amount and due date read from the invoice); none is
// computed here.

import { formatMinor, type Minor } from '../../../../packages/domain/src/money.js';
import type { MailMessage } from '../../../../packages/integrations/src/mailer.js';
import type { PushMessage } from './seams.js';

export type Locale = 'sr-Latn' | 'en';

// One invoice waiting for the recipient's approval.
export interface PendingItem {
  caseId: string;
  company: string;
  supplier: string | null;
  invoiceNo: string | null;
  amount: Minor | null;
  dueDate: string | null; // YYYY-MM-DD
}

export type Email = Omit<MailMessage, 'to'>;

export const approvalLink = (appUrl: string, caseId: string) => `${appUrl.replace(/\/+$/, '')}/approvals?case=${encodeURIComponent(caseId)}`;
export const settingsLink = (appUrl: string) => `${appUrl.replace(/\/+$/, '')}/settings/notifications`;

const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatDay(locale: Locale, day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  const [, y, mo, d] = m;
  return locale === 'en' ? `${Number(d)} ${MONTHS_EN[Number(mo) - 1]} ${y}` : `${d}.${mo}.${y}.`;
}

// "1 račun čeka", "3 računa čekaju", "5 računa čeka" / "1 invoice waits", "3 invoices wait".
export function waitingCount(locale: Locale, n: number): string {
  if (locale === 'en') return n === 1 ? '1 invoice waits for your approval' : `${n} invoices wait for your approval`;
  const one = n % 10 === 1 && n % 100 !== 11;
  const few = n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14);
  if (one) return `${n} račun čeka vaše odobrenje`;
  return few ? `${n} računa čekaju vaše odobrenje` : `${n} računa čeka vaše odobrenje`;
}

const L = {
  'sr-Latn': {
    hello: 'Zdravo,',
    one: 'Račun čeka vaše odobrenje:',
    many: 'Ovi računi čekaju vaše odobrenje:',
    company: 'Firma',
    supplier: 'Dobavljač',
    unknownSupplier: 'nepoznat dobavljač',
    invoice: 'Račun',
    amount: 'Iznos',
    due: 'Rok plaćanja',
    noDue: 'nije naveden',
    open: 'Otvorite račun i odlučite:',
    digest: 'Dnevni pregled',
    settings: 'Podešavanja obaveštenja:',
    footer: 'Ovo je automatska poruka. Odgovor na nju niko ne čita.',
  },
  en: {
    hello: 'Hello,',
    one: 'An invoice waits for your approval:',
    many: 'These invoices wait for your approval:',
    company: 'Company',
    supplier: 'Supplier',
    unknownSupplier: 'unknown supplier',
    invoice: 'Invoice',
    amount: 'Amount',
    due: 'Due',
    noDue: 'not given',
    open: 'Open the invoice and decide:',
    digest: 'Daily summary',
    settings: 'Notification settings:',
    footer: 'This is an automatic message. Replies are not read.',
  },
} as const;

function itemLines(locale: Locale, appUrl: string, item: PendingItem): string[] {
  const t = L[locale];
  return [
    `  ${t.company}: ${item.company}`,
    `  ${t.supplier}: ${item.supplier ?? t.unknownSupplier}`,
    ...(item.invoiceNo ? [`  ${t.invoice}: ${item.invoiceNo}`] : []),
    ...(item.amount !== null ? [`  ${t.amount}: ${formatMinor(item.amount)} RSD`] : []),
    `  ${t.due}: ${item.dueDate ? formatDay(locale, item.dueDate) : t.noDue}`,
    `  ${t.open} ${approvalLink(appUrl, item.caseId)}`,
  ];
}

const footer = (locale: Locale, appUrl: string) => ['', `${L[locale].settings} ${settingsLink(appUrl)}`, L[locale].footer, '', 'StockMind'];

// One approval request, sent when decide() puts a case into needs_approval.
export function approvalRequestEmail(locale: Locale, appUrl: string, item: PendingItem): Email {
  const t = L[locale];
  return {
    subject: waitingCount(locale, 1),
    text: [t.hello, '', t.one, '', ...itemLines(locale, appUrl, item), ...footer(locale, appUrl)].join('\n'),
  };
}

// The daily digest: every invoice waiting for the recipient, by due date.
// Never called with an empty list (no digest when nothing is pending).
export function digestEmail(locale: Locale, appUrl: string, items: PendingItem[]): Email {
  if (items.length === 0) throw new Error('digestEmail: nothing is pending, so no digest is sent');
  const t = L[locale];
  const blocks = items.flatMap((item, i) => [...(i > 0 ? [''] : []), ...itemLines(locale, appUrl, item)]);
  return {
    subject: `${t.digest}: ${waitingCount(locale, items.length)}`,
    text: [t.hello, '', items.length === 1 ? t.one : t.many, '', ...blocks, ...footer(locale, appUrl)].join('\n'),
  };
}

// The web-push form of an approval request: no amount, no supplier.
export const approvalRequestPush = (locale: Locale, appUrl: string, caseId: string): PushMessage => ({
  title: 'StockMind',
  body: waitingCount(locale, 1),
  url: approvalLink(appUrl, caseId),
});
