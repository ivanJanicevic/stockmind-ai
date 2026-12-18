// Documents as stored originals (E03-T3). The bytes go to object storage under
// a content address, org/<orgId>/doc/<sha256>, written with If-None-Match: *
// so an object is never replaced; the bucket keeps versions and has object
// lock on, and the app's storage user may only put and get (docker/minio).
// Downloads are streamed by the API after its permission check (plan D5), so
// there are no presigned URLs: openDocument finds the row under row-level
// security first, then opens the object.

import type { Readable } from 'node:stream';

import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

import { pdfText } from '../../../domain/src/pdf.js';
import { documentKey, documentRow, insertDocumentText, sha256Hex } from '../import/documents.js';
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

// The document of these bytes for the company, if it is stored already.
const findStored = (trx: Tx, input: StoreDocumentInput, sha256: string) =>
  trx
    .selectFrom('document')
    .select(['id', 'media_type'])
    .where('org_id', '=', input.orgId)
    .where('company_id', '=', input.companyId)
    .where('sha256', '=', sha256)
    .executeTakeFirst();

// Puts the object and returns its version. 412: the object exists already. Its
// key is its sha256, so it holds these bytes (another company of the org, or
// an earlier rolled-back upload), and HeadObject gives its version. That is
// the latest version: a plain put to the key before this upload would be the
// one pinned.
async function putObject(s3: Storage, key: string, bytes: Uint8Array, mediaType: string): Promise<string> {
  let version: string | undefined;
  try {
    version = (await s3.client.send(new PutObjectCommand({ Bucket: s3.bucket, Key: key, Body: bytes, ContentType: mediaType, IfNoneMatch: '*' }))).VersionId;
  } catch (err) {
    if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 412) throw err;
    version = (await s3.client.send(new HeadObjectCommand({ Bucket: s3.bucket, Key: key }))).VersionId;
  }
  if (!version) throw new Error(`object ${key} has no version id: the bucket must keep versions`);
  return version;
}

// Stores an uploaded or received file. Throws UploadRejected (limits.ts) for a
// file type or size that isn't accepted. Uploading the same bytes again for
// the same company is a no-op that returns the existing document.
//
// The order: the row needs the object's version and can't be updated later
// (document is immutable for the app role), so the object is put before the
// row is inserted. The company is looked up first, under row-level security:
// it is found only when input.orgId is the current tenant, so a foreign org is
// rejected before anything reaches storage, and an object is only ever put
// under the caller's own org prefix. A failure or rollback after the put
// leaves only an unreferenced object there, which the next upload of those
// bytes reuses.
export async function storeDocument(trx: Tx, input: StoreDocumentInput, s3: Storage = storage()): Promise<StoredDocument> {
  const type = checkUpload(input.bytes);
  const sha256 = sha256Hex(input.bytes);

  const existing = await findStored(trx, input, sha256);
  if (existing) return { id: existing.id, sha256, mediaType: existing.media_type, created: false };

  const company = await trx.selectFrom('company').select('id').where('org_id', '=', input.orgId).where('id', '=', input.companyId).executeTakeFirst();
  if (!company) throw new Error(`storeDocument: company ${input.companyId} not found in organization ${input.orgId}`);

  const storageVersion = await putObject(s3, documentKey(input.orgId, sha256), input.bytes, type.mediaType);

  const row = documentRow(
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
  const inserted = await trx
    .insertInto('document')
    .values({ ...row, storage_version: storageVersion })
    .onConflict((oc) => oc.columns(['org_id', 'company_id', 'sha256']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!inserted) {
    // A concurrent upload of the same bytes committed first.
    const stored = await findStored(trx, input, sha256);
    if (!stored) throw new Error(`storeDocument: document ${sha256} conflicts but is not visible`);
    return { id: stored.id, sha256, mediaType: stored.media_type, created: false };
  }

  if (type === FILE_TYPES.pdf) {
    const text = textLayer(input.bytes);
    if (text !== undefined) await insertDocumentText(trx, input.orgId, inserted.id, 'pdf_text', text);
  }
  return { id: inserted.id, sha256, mediaType: type.mediaType, created: true };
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
// (row-level security hides it): the API answers 404 either way. Always reads
// the version pinned in the row, so a later put to the key changes nothing.
export async function openDocument(trx: Tx, id: string, s3: Storage = storage()): Promise<OpenedDocument | null> {
  const row = await trx
    .selectFrom('document')
    .select(['id', 'media_type', 'size_bytes', 'original_name', 'sha256', 'storage_key', 'storage_version'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) return null;
  if (row.storage_version === null) throw new Error(`document ${row.id}: no object was stored for it (imported or seeded row)`);
  const res = await s3.client.send(new GetObjectCommand({ Bucket: s3.bucket, Key: row.storage_key, VersionId: row.storage_version }));
  if (!res.Body) throw new Error(`document ${row.id}: object ${row.storage_key} has no body`);
  return { id: row.id, mediaType: row.media_type, sizeBytes: row.size_bytes, originalName: row.original_name, sha256: row.sha256, body: res.Body as Readable };
}
