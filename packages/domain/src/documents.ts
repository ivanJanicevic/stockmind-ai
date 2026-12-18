// Supplier documents (invoice = "faktura", delivery note = "otpremnica"):
// what the clerk agents return, how their answers are parsed, and how every
// returned value is checked against the document text before it is used.

import {
  compact,
  dateInQuote,
  extractJson,
  isNumber,
  isObject,
  isString,
  quoteInSource,
  sourced,
  squash,
  type Parsed,
  type Sourced,
} from './parsing.js';
import { Decimal, exactMinor, formatSr, parseSrDecimal, toDecimal, type Minor } from './money.js';

export interface InvoiceLine {
  code: string;
  name: string;
  quantity: Decimal;
  unit: string;
  unitPrice: Decimal; // excl. VAT
  vatRate: number;
  lineTotal: Minor; // incl. VAT
  quote: string;
}

export interface InvoiceDoc {
  invoiceNumber: Sourced<string>;
  supplierName: Sourced<string>;
  supplierPib: Sourced<string>;
  supplierAccount: Sourced<string>;
  issueDate: Sourced<string>; // YYYY-MM-DD
  dueDate: Sourced<string>;
  deliveryNote: Sourced<string>;
  totalAmount: Sourced<Minor>; // "Za uplatu"
  lines: InvoiceLine[];
}

export interface NoteLine {
  code: string;
  name: string;
  unit: string;
  quantity: Decimal;
  expiryDate: string; // YYYY-MM-DD or "" when not printed
  quote: string;
}

export interface NoteDoc {
  noteNumber: Sourced<string>;
  supplierPib: Sourced<string>;
  deliveryDate: Sourced<string>;
  lines: NoteLine[];
}

// Numbers as printed in one table row or label, token by token, so adjacent
// columns ("96 kom 79,00 0% 20 9.100,80") are never merged.
export function numbersIn(quote: string): Decimal[] {
  return quote
    .split(/\s+/)
    .map((t) => t.replace(/[%:]$/, ''))
    .filter((t) => /^\d{1,3}(\.\d{3})+(,\d+)?$|^\d+(,\d+)?$/.test(t))
    .map(parseSrDecimal);
}

const has = (numbers: Decimal[], amount: Minor) => numbers.some((x) => x.eq(toDecimal(amount)));

// How a value must appear in a printed row: money with cents ("175,00",
// "9.240,00"), counts and rates as plain numbers ("48", "10", "0,25").
const printedAs = (n: Decimal | Minor | number, money: boolean) => {
  const d = typeof n === 'bigint' ? toDecimal(n) : n;
  return money ? formatSr(d, 2, 2) : formatSr(d, 0, 3);
};
const tokensOf = (quote: string) => new Set(quote.split(/\s+/).map((t) => t.replace(/[%:]$/, '')));

function lines<T>(raw: unknown, parse: (item: Record<string, unknown>, i: number) => T): T[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('lines must be a non-empty array');
  return raw.map((item: unknown, i: number) => {
    if (!isObject(item)) throw new Error(`lines[${i}] must be an object`);
    return parse(item, i);
  });
}

const field = <T>(item: Record<string, unknown>, key: string, i: number, guard: (x: unknown) => x is T): T => {
  if (!guard(item[key])) throw new Error(`lines[${i}].${key} is missing or has the wrong type`);
  return item[key] as T;
};
const anyString = (x: unknown): x is string => typeof x === 'string';
// Agent answers carry JSON numbers: quantities and unit prices become exact
// decimals, amounts whole para (an amount with fractions of a para is rejected).
const decimal = (n: number) => new Decimal(n);
const amount = (n: number, name: string): Minor => {
  try {
    return exactMinor(n);
  } catch {
    throw new Error(`${name} must be an amount with at most 2 decimals`);
  }
};
const sourcedAmount = (v: unknown, name: string): Sourced<Minor> => {
  const s = sourced(v, name, isNumber);
  return { value: amount(s.value, name), quote: s.quote };
};

export function parseInvoice(answer: string): Parsed<InvoiceDoc> {
  try {
    const raw = extractJson(answer);
    if (!isObject(raw)) throw new Error('answer is not an object');
    return {
      ok: true,
      value: {
        invoiceNumber: sourced(raw.invoiceNumber, 'invoiceNumber', isString),
        supplierName: sourced(raw.supplierName, 'supplierName', isString),
        supplierPib: sourced(raw.supplierPib, 'supplierPib', isString),
        supplierAccount: sourced(raw.supplierAccount, 'supplierAccount', isString),
        issueDate: sourced(raw.issueDate, 'issueDate', isString),
        dueDate: sourced(raw.dueDate, 'dueDate', isString),
        deliveryNote: sourced(raw.deliveryNote, 'deliveryNote', isString),
        totalAmount: sourcedAmount(raw.totalAmount, 'totalAmount'),
        lines: lines(raw.lines, (item, i) => ({
          code: field(item, 'code', i, isString),
          name: field(item, 'name', i, isString),
          quantity: decimal(field(item, 'quantity', i, isNumber)),
          unit: field(item, 'unit', i, isString),
          unitPrice: decimal(field(item, 'unitPrice', i, isNumber)),
          vatRate: field(item, 'vatRate', i, isNumber),
          lineTotal: amount(field(item, 'lineTotal', i, isNumber), `lines[${i}].lineTotal`),
          quote: field(item, 'quote', i, isString),
        })),
      },
    };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

export function parseNote(answer: string): Parsed<NoteDoc> {
  try {
    const raw = extractJson(answer);
    if (!isObject(raw)) throw new Error('answer is not an object');
    return {
      ok: true,
      value: {
        noteNumber: sourced(raw.noteNumber, 'noteNumber', isString),
        supplierPib: sourced(raw.supplierPib, 'supplierPib', isString),
        deliveryDate: sourced(raw.deliveryDate, 'deliveryDate', isString),
        lines: lines(raw.lines, (item, i) => ({
          code: field(item, 'code', i, isString),
          name: field(item, 'name', i, isString),
          unit: field(item, 'unit', i, isString),
          quantity: decimal(field(item, 'quantity', i, isNumber)),
          expiryDate: field(item, 'expiryDate', i, anyString),
          quote: field(item, 'quote', i, isString),
        })),
      },
    };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

// Messages are for the person who re-checks the invoice: which field or item,
// what the clerk read, and what the document prints.
const FIELD: Record<string, string> = {
  invoiceNumber: 'Invoice number',
  supplierName: 'Supplier name',
  supplierPib: 'Supplier PIB',
  supplierAccount: 'Bank account',
  deliveryNote: 'Delivery note number',
  issueDate: 'Issue date',
  dueDate: 'Due date',
  totalAmount: 'Total to pay',
  noteNumber: 'Delivery note number',
  deliveryDate: 'Delivery date',
};
const item = (l: { code: string; name: string }) => `${l.code} ${l.name}`;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// What the row actually prints for the quantity: on an invoice the read
// quantity and the unit after it ("22 kom"); on a delivery note the read unit
// and the number after it ("kom 120").
function printedQuantity(quote: string, quantity: Decimal, unit: string, unitFirst: boolean): string | undefined {
  const re = unitFirst
    ? new RegExp(`(?:^|\\s)(${escapeRe(unit)} \\d[\\d.,]*)(?=\\s|$)`, 'u')
    : new RegExp(`(?:^|\\s)(${escapeRe(printedAs(quantity, false))} [\\p{L}.]+)(?=\\s|$)`, 'u');
  return re.exec(quote)?.[1];
}

// Header field checks: the quote is in the document and contains the value.
function checkText(problems: string[], name: string, s: Sourced<string>, text: string): void {
  const label = FIELD[name] ?? name;
  if (!quoteInSource(s.quote, text)) problems.push(`${label}: the quoted text "${s.quote}" is not on the document`);
  else if (!compact(s.quote).includes(compact(s.value))) problems.push(`${label}: read "${s.value}", but the document says "${s.quote}"`);
}
function checkDate(problems: string[], name: string, s: Sourced<string>, text: string): void {
  const label = FIELD[name] ?? name;
  if (!quoteInSource(s.quote, text)) problems.push(`${label}: the quoted text "${s.quote}" is not on the document`);
  else if (!dateInQuote(s.value, s.quote)) problems.push(`${label}: read ${s.value}, but the document says "${s.quote}"`);
}
// A line quote must be one whole printed row: a shortened quote could hide a
// column (e.g. the expiry date), a longer one could borrow the next row's values.
const isWholeLine = (quote: string, text: string) => text.split('\n').some((line) => squash(line) === squash(quote));

function checkLine(problems: string[], name: string, quote: string, text: string, code: string, values: { n: Decimal | Minor | number; money: boolean }[]): void {
  if (!isWholeLine(quote, text)) return void problems.push(`${name}: the quoted row is not a whole row of the document ("${quote}")`);
  if (!compact(quote).includes(compact(code))) return void problems.push(`${name}: the quoted row doesn't contain the code ${code} ("${quote}")`);
  const tokens = tokensOf(quote);
  const missing = values.filter(({ n, money }) => !tokens.has(printedAs(n, money))).map(({ n, money }) => printedAs(n, money));
  if (missing.length) problems.push(`${name}: read ${missing.join(', ')}, which ${missing.length > 1 ? 'are' : 'is'} not printed in the row "${quote}"`);
}

// One message per value that can't be traced to the document text.
export function verifyInvoice(doc: InvoiceDoc, text: string): string[] {
  const problems: string[] = [];
  checkText(problems, 'invoiceNumber', doc.invoiceNumber, text);
  checkText(problems, 'supplierName', doc.supplierName, text);
  checkText(problems, 'supplierPib', doc.supplierPib, text);
  checkText(problems, 'supplierAccount', doc.supplierAccount, text);
  checkText(problems, 'deliveryNote', doc.deliveryNote, text);
  checkDate(problems, 'issueDate', doc.issueDate, text);
  checkDate(problems, 'dueDate', doc.dueDate, text);
  if (!quoteInSource(doc.totalAmount.quote, text)) problems.push(`Total to pay: the quoted text "${doc.totalAmount.quote}" is not on the document`);
  else if (!has(numbersIn(doc.totalAmount.quote), doc.totalAmount.value)) problems.push(`Total to pay: read ${printedAs(doc.totalAmount.value, true)}, but the document says "${doc.totalAmount.quote}"`);
  doc.lines.forEach((l) => {
    // Quantity must be the column before the unit ("96 kom"), not any number in the row.
    if (!compact(l.quote).includes(compact(`${printedAs(l.quantity, false)} ${l.unit}`))) {
      const printed = printedQuantity(l.quote, l.quantity, l.unit, false);
      problems.push(`${item(l)}: read quantity "${printedAs(l.quantity, false)} ${l.unit}", ${printed ? `the invoice prints "${printed}"` : `not printed as such in the row "${l.quote}"`}`);
    }
    checkLine(problems, item(l), l.quote, text, l.code, [
      { n: l.quantity, money: false },
      { n: l.unitPrice, money: true },
      { n: l.vatRate, money: false },
      { n: l.lineTotal, money: true },
    ]);
  });
  return problems;
}

export function verifyNote(doc: NoteDoc, text: string): string[] {
  const problems: string[] = [];
  checkText(problems, 'noteNumber', doc.noteNumber, text);
  checkText(problems, 'supplierPib', doc.supplierPib, text);
  checkDate(problems, 'deliveryDate', doc.deliveryDate, text);
  doc.lines.forEach((l) => {
    checkLine(problems, item(l), l.quote, text, l.code, [{ n: l.quantity, money: false }]);
    // Delivery notes print unit then quantity ("kom 120").
    if (!compact(l.quote).includes(compact(`${l.unit} ${printedAs(l.quantity, false)}`))) {
      const printed = printedQuantity(l.quote, l.quantity, l.unit, true);
      problems.push(`${item(l)}: read quantity "${l.unit} ${printedAs(l.quantity, false)}", ${printed ? `the delivery note prints "${printed}"` : `not printed as such in the row "${l.quote}"`}`);
    }
    if (l.expiryDate && !dateInQuote(l.expiryDate, l.quote)) problems.push(`${item(l)}: read expiry ${l.expiryDate}, which is not in the row "${l.quote}"`);
    if (!l.expiryDate && /\d{2}\.\d{2}\.\d{4}/.test(l.quote)) problems.push(`${item(l)}: the row prints an expiry date but none was read ("${l.quote}")`);
  });
  return problems;
}

// ── Supplier price lists (E07-T6) ──────────────────────────────────────────
// What the price-list clerk (extract_price_list) returns for a text-PDF price
// list. Every field is { value, quote }, and every quote must be one whole
// line of the document text: code, name and price from the row itself; unit,
// VAT rate and valid-from from the row or from a header line that applies to
// it ("PDV 20%", "Važi od 01.01.2027"). Only the net price is read (no
// rebates or discount tiers).

export interface PriceListRow {
  code: Sourced<string>; // the supplier's code, as printed
  name: Sourced<string>;
  unit: Sourced<string>; // "" (and quote "") when no unit is printed
  price: Sourced<Decimal>; // excl. VAT, per unit
  vatRate: Sourced<number>; // percent
  validFrom: Sourced<string>; // YYYY-MM-DD, "" (and quote "") when not printed
}

export interface PriceListDoc {
  rows: PriceListRow[];
}

// A row with the result of checking it against the document text.
export interface CheckedPriceListRow extends PriceListRow {
  line: number; // 1-based text line the row's price is quoted from; 0 when it isn't a whole line
  problems: string[]; // empty: verified
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function parsePriceList(answer: string): Parsed<PriceListDoc> {
  try {
    const raw = extractJson(answer);
    if (!isObject(raw) || !Array.isArray(raw.rows) || raw.rows.length === 0) throw new Error('answer must be { rows: [...] } with at least one row');
    const rows = raw.rows.map((r: unknown, i: number): PriceListRow => {
      if (!isObject(r)) throw new Error(`rows[${i}] must be an object`);
      const price = sourced(r.price, `rows[${i}].price`, isNumber);
      const vatRate = sourced(r.vatRate, `rows[${i}].vatRate`, isNumber);
      const validFrom = sourced(r.validFrom, `rows[${i}].validFrom`, anyString);
      if (price.value < 0) throw new Error(`rows[${i}].price must not be negative`);
      if (vatRate.value < 0) throw new Error(`rows[${i}].vatRate must not be negative`);
      if (validFrom.value !== '' && !ISO_DATE.test(validFrom.value)) throw new Error(`rows[${i}].validFrom must be YYYY-MM-DD or ""`);
      return {
        code: sourced(r.code, `rows[${i}].code`, isString),
        name: sourced(r.name, `rows[${i}].name`, isString),
        unit: sourced(r.unit, `rows[${i}].unit`, anyString),
        price: { value: decimal(price.value), quote: price.quote },
        vatRate,
        validFrom,
      };
    });
    return { ok: true, value: { rows } };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

// A unit price as printed: with cents, and every further decimal it has
// ("72,00", "1.250,50", "12,345").
const printedPrice = (d: Decimal) => formatSr(d, 2, Math.max(2, d.decimalPlaces()));
const lineOf = (quote: string, text: string) => (quote.trim() === '' ? 0 : text.split('\n').findIndex((line) => squash(line) === squash(quote)) + 1);

// Each row with its problems: a quote that is not a whole line of the text, a
// value that is not printed in its quote, a code, name or price quoted from
// different lines (a price borrowed from another row), or a code read on
// more than one row (which of the prices is agreed is for a person to say).
export function checkPriceList(doc: PriceListDoc, text: string): CheckedPriceListRow[] {
  const count = new Map<string, number>();
  for (const r of doc.rows) count.set(r.code.value, (count.get(r.code.value) ?? 0) + 1);
  return doc.rows.map((r) => {
    const row = `${r.code.value} ${r.name.value}`;
    const problems: string[] = [];
    const check = (label: string, quote: string, shown: string, printed: (quote: string) => boolean) => {
      if (quote.trim() === '' || !isWholeLine(quote, text)) problems.push(`${row}: the ${label} quote is not a whole line of the document ("${quote}")`);
      else if (!printed(quote)) problems.push(`${row}: read ${label} ${shown}, which is not printed in "${quote}"`);
    };
    const optional = (label: string, s: Sourced<string>, printed: (quote: string) => boolean) => {
      if (s.value !== '') check(label, s.quote, s.value, printed);
      else if (s.quote !== '') problems.push(`${row}: no ${label} was read, but one is quoted ("${s.quote}")`);
    };
    const price = printedPrice(r.price.value);
    const vat = printedAs(r.vatRate.value, false);
    check('code', r.code.quote, r.code.value, (q) => tokensOf(q).has(r.code.value.trim()));
    check('name', r.name.quote, `"${r.name.value}"`, (q) => quoteInSource(r.name.value, q));
    check('price', r.price.quote, price, (q) => tokensOf(q).has(price));
    check('VAT rate', r.vatRate.quote, `${vat}%`, (q) => tokensOf(q).has(vat));
    optional('unit', r.unit, (q) => tokensOf(q).has(r.unit.value.trim()));
    optional('valid-from date', r.validFrom, (q) => dateInQuote(r.validFrom.value, q));
    if (squash(r.code.quote) !== squash(r.price.quote) || squash(r.name.quote) !== squash(r.price.quote)) {
      problems.push(`${row}: the code, name and price must be quoted from the same row`);
    }
    if ((count.get(r.code.value) ?? 0) > 1) problems.push(`${row}: the code ${r.code.value} is read on more than one row`);
    return { ...r, line: lineOf(r.price.quote, text), problems };
  });
}

// One message per value that can't be traced to the document text.
export const verifyPriceList = (doc: PriceListDoc, text: string): string[] => checkPriceList(doc, text).flatMap((r) => r.problems);
