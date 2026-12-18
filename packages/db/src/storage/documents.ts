// Documents as stored originals (E03-T3). The bytes go to object storage under
// a content address, org/<orgId>/doc/<sha256>, written with If-None-Match: *
// so an object is never replaced; the bucket keeps versions and has object
// lock on, and the app's storage user may only put and get (docker/minio).
// Downloads are streamed by the API after its permission check (plan D5), so
// there are no presigned URLs: openDocument finds the row under row-level
// security first, then opens the object.

import type { Readable } from 'node:stream';

import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

import { pdfText } from '../../../domain/src/pdf.js';
import { documentKey, insertDocument, insertDocumentText, sha256Hex } from '../import/documents.js';
import type { DocumentChannel, DocumentKind } from '../schema.js';
import type { Tx } from '../tx.js';
import { checkUpload, FILE_TYPES } from './limits.js';
import { storage, type Storage } from './s3.js';

export interface StoreDocumentInput {
  orgId: string;
  companyId: string; // document.company_id is required
  bytes: Uint8Array;
  kind: DocumentKind;
  channel: DocumentChannel;
  receivedBy?: string;
  originalName?: string;
}

export interface StoredDocument {
  id: string;
  sha256: string;
  mediaType: string;
  created: boolean; // false: the same bytes were already stored for this company
}

const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

// The text layer of a text PDF; a scanned or encrypted PDF has none (OCR is
// E09), and it is still stored.
function textLayer(bytes: Uint8Array): string | undefined {
  try {
    const text = pdfText(asBuffer(bytes));
    return text.trim() ? text : undefined;
  } catch {
    return undefined;
  }
}

// Stores an uploaded or received file. Throws UploadRejected (limits.ts) for a
// file type or size that isn't accepted. Uploading the same bytes again for
// the same company is a no-op that returns the existing document. The row is
// written before the object, so row-level security rejects a foreign org
// before anything reaches storage; a rollback after the put leaves only an
// unreferenced object, which the next upload of those bytes reuses.
export async function storeDocument(trx: Tx, input: StoreDocumentInput, s3: Storage = storage()): Promise<StoredDocument> {
  const type = checkUpload(input.bytes);
  const sha256 = sha256Hex(input.bytes);

  const existing = await trx
    .selectFrom('document')
    .select(['id', 'media_type'])
    .where('org_id', '=', input.orgId)
    .where('company_id', '=', input.companyId)
    .where('sha256', '=', sha256)
    .orderBy('received_at')
    .limit(1)
    .executeTakeFirst();
  if (existing) return { id: existing.id, sha256, mediaType: existing.media_type, created: false };

  const id = await insertDocument(
    trx,
    { orgId: input.orgId, companyId: input.companyId },
    {
      kind: input.kind,
      channel: input.channel,
      bytes: input.bytes,
      mediaType: type.mediaType,
      ...(input.originalName !== undefined && { originalName: input.originalName }),
      ...(input.receivedBy !== undefined && { receivedBy: input.receivedBy }),
    }
  );
  if (type === FILE_TYPES.pdf) {
    const text = textLayer(input.bytes);
    if (text !== undefined) await insertDocumentText(trx, input.orgId, id, 'pdf_text', text);
  }

  try {
    await s3.client.send(
      new PutObjectCommand({
        Bucket: s3.bucket,
        Key: documentKey(input.orgId, sha256),
        Body: input.bytes,
        ContentType: type.mediaType,
        IfNoneMatch: '*',
      })
    );
  } catch (err) {
    // 412: the object exists. Its key is its sha256, so it holds these bytes
    // (another company of the org, or an earlier rolled-back upload).
    if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 412) throw err;
  }
  return { id, sha256, mediaType: type.mediaType, created: true };
}

export interface OpenedDocument {
  id: string;
  mediaType: string;
  sizeBytes: bigint;
  originalName: string | null;
  sha256: string;
  body: Readable;
}

// null when the document doesn't exist or belongs to another organization
// (row-level security hides it): the API answers 404 either way.
export async function openDocument(trx: Tx, id: string, s3: Storage = storage()): Promise<OpenedDocument | null> {
  const row = await trx
    .selectFrom('document')
    .select(['id', 'media_type', 'size_bytes', 'original_name', 'sha256', 'storage_key'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) return null;
  const res = await s3.client.send(new GetObjectCommand({ Bucket: s3.bucket, Key: row.storage_key }));
  if (!res.Body) throw new Error(`document ${row.id}: object ${row.storage_key} has no body`);
  return { id: row.id, mediaType: row.media_type, sizeBytes: row.size_bytes, originalName: row.original_name, sha256: row.sha256, body: res.Body as Readable };
}
