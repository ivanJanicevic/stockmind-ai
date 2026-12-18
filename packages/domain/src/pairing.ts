// Pairing an invoice with our receipts (E10-T2), the pure part. The exact
// rule: same company, same supplier PIB, and the invoice's delivery-note
// reference equal to the receipt's note number after `compact`. An invoice
// may cite several notes (partial deliveries invoiced together). With no
// reference, receipts are only ranked as candidates; a person pairs.

import type { InvoiceDoc } from './documents.js';
import { Decimal } from './money.js';
import { compact } from './parsing.js';

// Receipts within this many days of the invoice's issue date are candidates.
export const PAIRING_WINDOW_DAYS = 7;

// The delivery-note numbers an invoice reference cites, compacted, in order
// and without repeats. Several numbers are separated by "," or ";" (never
// "/", which is part of numbers like "HSD-11/2026-0412"). "" cites none.
export function noteRefs(reference: string): string[] {
  const refs = reference.split(/[,;\n]/).map(compact).filter((r) => r !== '');
  return [...new Set(refs)];
}

// The invoice reference and the receipts' note numbers cite the same notes.
export function sameNoteRefs(reference: string, noteNumbers: string[]): boolean {
  const cited = noteRefs(reference);
  const notes = [...new Set(noteNumbers.map(compact))];
  return cited.length > 0 && cited.length === notes.length && cited.every((r) => notes.includes(r));
}

// A confirmed receipt of the invoice's supplier that no invoice uses yet.
export interface CandidateReceipt {
  receiptId: string;
  noteNo: string | null;
  deliveryDate: string; // YYYY-MM-DD
  lines: { code: string; quantity: Decimal }[];
}

// What the case view shows for one candidate: facts only, no score.
export interface PairingCandidate {
  receiptId: string;
  noteNo: string | null;
  deliveryDate: string;
  daysFromIssue: number | null; // null when the invoice's issue date wasn't read as a date
  sharedCodes: number; // invoiced codes the receipt has
  invoiceCodes: number;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

// Candidates for an invoice with no usable reference: receipts delivered
// within PAIRING_WINDOW_DAYS of the issue date (all of them when the issue
// date isn't a date), ranked by item overlap, then by how close the receipt's
// quantities at the invoice's prices come to the invoice's net amount, then
// by date distance. The caller passes only the supplier's free receipts.
export function rankCandidates(invoice: InvoiceDoc, receipts: CandidateReceipt[]): PairingCandidate[] {
  const issue = DAY.test(invoice.issueDate.value) ? invoice.issueDate.value : null;
  const codes = new Set(invoice.lines.map((l) => l.code));
  const priceOf = new Map(invoice.lines.map((l) => [l.code, l.unitPrice]));
  const net = invoice.lines.reduce((sum, l) => sum.plus(l.quantity.times(l.unitPrice)), new Decimal(0));

  const ranked = receipts
    .map((r) => {
      const days = issue ? Math.abs(daysBetween(issue, r.deliveryDate)) : null;
      const shared = new Set(r.lines.filter((l) => codes.has(l.code)).map((l) => l.code)).size;
      const value = r.lines.reduce((sum, l) => sum.plus(l.quantity.times(priceOf.get(l.code) ?? 0)), new Decimal(0));
      return { r, days, shared, gap: value.minus(net).abs() };
    })
    .filter((x) => x.days === null || x.days <= PAIRING_WINDOW_DAYS)
    .sort(
      (a, b) =>
        b.shared - a.shared ||
        a.gap.comparedTo(b.gap) ||
        (a.days ?? 0) - (b.days ?? 0) ||
        (a.r.noteNo ?? '').localeCompare(b.r.noteNo ?? '') ||
        a.r.receiptId.localeCompare(b.r.receiptId)
    );
  return ranked.map(({ r, days, shared }) => ({
    receiptId: r.receiptId,
    noteNo: r.noteNo,
    deliveryDate: r.deliveryDate,
    daysFromIssue: days,
    sharedCodes: shared,
    invoiceCodes: codes.size,
  }));
}
