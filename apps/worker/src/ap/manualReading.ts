// Manual reading fallback (E10-T6): when an agent can't read a document
// (terminal error, budget, no text yet) the bookkeeper enters its fields by
// hand, next to the document view (the form is E11). This is the service
// behind that form; the API calls it in the user's transaction (withTenant).
//
// The entered reading has the clerk's shape (InvoiceDoc / NoteDoc: every
// value with the quote it was read from) and is treated like the clerk's:
//   - with a text layer, every value must quote it: verifyInvoice /
//     verifyNote run first, and a reading that contradicts the document is
//     rejected (nothing is stored);
//   - without one, nothing can be verified: the reading is stored as failed
//     and the match holds the case (invoice_sources / note_sources fail).
// Every entered value also gets a user SourceRef ({kind:'user', userId, at},
// with its quote), stored with the reading (payload.sources). The extraction
// is method 'manual', so the case shows it was entered by hand; the action is
// audited on the document and on its case. An invoice reading then goes
// through case.pair (events.ts readingEntered), which moves the case
// (fields_entered) or re-matches it; only decide() decides.

import { verifyInvoice, verifyNote, type InvoiceDoc, type NoteDoc } from '../../../../packages/domain/src/documents.js';
import type { SourceRef } from '../../../../packages/domain/src/sources.js';
import { audit } from '../../../../packages/db/src/audit.js';
import { insertExtraction } from '../../../../packages/db/src/import/documents.js';
import type { TextLayer } from '../../../../packages/db/src/schema.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { readingEntered } from './events.js';

const LAYERS: TextLayer[] = ['ubl', 'pdf_text', 'ocr']; // as the reading jobs: the text a reading is verified against
const INVOICE_KINDS = ['invoice', 'corrected_invoice', 'credit_note'];

export const NO_TEXT_LAYER = 'entered by hand: the document has no text layer to verify the values against';

export type ManualReading = { kind: 'invoice'; doc: InvoiceDoc } | { kind: 'delivery_note'; doc: NoteDoc };

export interface EnterReading {
  orgId: string;
  documentId: string;
  userId: string; // the bookkeeper who entered the fields
  reading: ManualReading;
  correctsCaseId?: string | null; // the document is the corrected invoice of this case (correction.unread)
  at?: Date; // when the fields were entered; now by default
}

export type EnterResult = { ok: true; extractionId: string; jobId: string | null } | { ok: false; problems: string[] };

export async function enterReading(trx: Tx, input: EnterReading): Promise<EnterResult> {
  const { orgId, documentId, userId, reading } = input;
  const correctsCaseId = input.correctsCaseId ?? null;
  const doc = await trx.selectFrom('document').select(['id', 'kind', 'sha256']).where('id', '=', documentId).executeTakeFirstOrThrow();
  const fits = reading.kind === 'invoice' ? INVOICE_KINDS.includes(doc.kind) : doc.kind === 'delivery_note';
  if (!fits) throw new Error(`document ${doc.id} is a ${doc.kind}, not a ${reading.kind === 'invoice' ? 'invoice' : 'delivery note'}`);
  if (correctsCaseId && reading.kind !== 'invoice') throw new Error('only an invoice can correct a case');

  if (reading.kind === 'delivery_note') {
    // The confirmed receipt is our receiving record and never changes (only a
    // receipt adjustment can), so its note isn't read again.
    const confirmed = await trx.selectFrom('receipt').select('id').where('delivery_note_document_id', '=', doc.id).where('status', '=', 'confirmed').executeTakeFirst();
    if (confirmed) return { ok: false, problems: [`delivery note ${doc.id} has a confirmed receipt (${confirmed.id}); change it with a receipt adjustment`] };
  }

  const text = await textLayer(trx, doc.id);
  const problems = text === null ? [NO_TEXT_LAYER] : reading.kind === 'invoice' ? verifyInvoice(reading.doc, text) : verifyNote(reading.doc, text);
  if (text !== null && problems.length) return { ok: false, problems };

  const at = (input.at ?? new Date()).toISOString();
  const sources = userSources(reading, { documentId: doc.id, sha256: doc.sha256, userId, at });
  const payload: (InvoiceDoc | NoteDoc) & { sources: Record<string, SourceRef> } = { ...reading.doc, sources };
  const extractionId = await insertExtraction(trx, orgId, doc.id, { method: 'manual', kind: reading.kind, payload, problems, createdBy: userId });

  const entered = { extractionId, method: 'manual', kind: reading.kind, problems, at };
  await audit(trx, { actor: { userId }, action: 'document.reading_entered', entity: 'document', id: doc.id, before: null, after: entered });
  if (reading.kind === 'invoice') {
    const c = correctsCaseId
      ? await trx.selectFrom('ap_case').select(['id', 'state', 'invoice_extraction_id']).where('id', '=', correctsCaseId).executeTakeFirst()
      : await trx.selectFrom('ap_case').select(['id', 'state', 'invoice_extraction_id']).where('invoice_document_id', '=', doc.id).executeTakeFirst();
    if (c) {
      await audit(trx, {
        actor: { userId },
        action: 'case.reading_entered',
        entity: 'ap_case',
        id: c.id,
        before: { state: c.state, invoiceExtractionId: c.invoice_extraction_id },
        after: { ...entered, documentId: doc.id, correction: correctsCaseId !== null },
      });
    }
  }
  const jobId = await readingEntered(trx, { orgId, documentId: doc.id, extractionId, kind: reading.kind, correctsCaseId });
  return { ok: true, extractionId, jobId };
}

// The document's text, from the first layer it has; null when it has none.
async function textLayer(trx: Tx, documentId: string): Promise<string | null> {
  const rows = await trx.selectFrom('document_text').select(['layer', 'text']).where('document_id', '=', documentId).orderBy('line_no').execute();
  const layer = LAYERS.find((l) => rows.some((r) => r.layer === l));
  if (!layer) return null;
  return rows
    .filter((r) => r.layer === layer)
    .map((r) => r.text)
    .join('\n');
}

// One user SourceRef per entered value: header fields by name, lines as
// lines[i], each with the quote it was entered with (if any).
function userSources(reading: ManualReading, by: { documentId: string; sha256: string; userId: string; at: string }): Record<string, SourceRef> {
  const ref = (quote: string): SourceRef => ({
    documentId: by.documentId,
    sha256: by.sha256,
    locator: { kind: 'user', userId: by.userId, at: by.at },
    ...(quote.trim() ? { quote } : {}),
  });
  const sources: Record<string, SourceRef> = {};
  for (const [name, value] of Object.entries(reading.doc)) {
    if (name !== 'lines') sources[name] = ref((value as { quote: string }).quote);
  }
  const lines: { quote: string }[] = reading.doc.lines;
  lines.forEach((l, i) => {
    sources[`lines[${i}]`] = ref(l.quote);
  });
  return sources;
}
