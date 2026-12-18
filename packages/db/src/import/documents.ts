// Documents as received: the row, its text layer and its readings. The bytes
// themselves go to object storage (E03-T3, storeDocument); here only the
// row with its content address is written.

import { createHash } from 'node:crypto';

import type { InvoiceDoc, NoteDoc } from '../../../domain/src/documents.js';
import { toJsonb } from '../codec.js';
import type { DocumentChannel, DocumentKind, ExtractionKind, ExtractionMethod, TextLayer } from '../schema.js';
import type { Tx } from '../tx.js';

export interface CompanyScope {
  orgId: string;
  companyId: string;
}

export const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
// Content-addressed: the same bytes always get the same key (E03-T3).
export const documentKey = (orgId: string, sha256: string) => `org/${orgId}/doc/${sha256}`;

export interface NewDocument {
  kind: DocumentKind;
  channel: DocumentChannel;
  bytes: Uint8Array;
  mediaType: string;
  originalName?: string;
  supplierId?: string;
  number?: string;
  receivedBy?: string;
}

// The document row; storeDocument adds the stored object's version to it.
export function documentRow(scope: CompanyScope, d: NewDocument) {
  const sha256 = sha256Hex(d.bytes);
  return {
    org_id: scope.orgId,
    company_id: scope.companyId,
    kind: d.kind,
    channel: d.channel,
    sha256,
    storage_key: documentKey(scope.orgId, sha256),
    size_bytes: d.bytes.byteLength,
    media_type: d.mediaType,
    original_name: d.originalName ?? null,
    supplier_id: d.supplierId ?? null,
    number: d.number ?? null,
    received_by: d.receivedBy ?? null,
  };
}

export async function insertDocument(trx: Tx, scope: CompanyScope, d: NewDocument): Promise<string> {
  const row = await trx.insertInto('document').values(documentRow(scope, d)).returning('id').executeTakeFirstOrThrow();
  return row.id;
}

// One row per line, 1-based; joining the lines with '\n' gives `text` back
// exactly (so verified quotes still match).
export async function insertDocumentText(trx: Tx, orgId: string, documentId: string, layer: TextLayer, text: string): Promise<void> {
  const rows = text.split('\n').map((line, i) => ({ org_id: orgId, document_id: documentId, layer, line_no: i + 1, text: line }));
  for (let i = 0; i < rows.length; i += 1000) await trx.insertInto('document_text').values(rows.slice(i, i + 1000)).execute();
}

export interface NewExtraction {
  method: ExtractionMethod;
  kind: ExtractionKind;
  payload: InvoiceDoc | NoteDoc;
  problems: string[]; // verifyInvoice / verifyNote
  agentCallId?: string;
  createdBy?: string;
}

export async function insertExtraction(trx: Tx, orgId: string, documentId: string, e: NewExtraction): Promise<string> {
  const row = await trx
    .insertInto('extraction')
    .values({
      org_id: orgId,
      document_id: documentId,
      method: e.method,
      payload_kind: e.kind,
      payload: toJsonb(e.payload),
      problems: e.problems,
      status: e.problems.length ? 'failed' : 'verified',
      agent_call_id: e.agentCallId ?? null,
      created_by: e.createdBy ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}
