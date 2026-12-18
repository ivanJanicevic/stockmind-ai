// Acceptance for E03-T3: documents are stored once per content address, the
// app's storage user can neither replace nor delete an object, uploads are
// checked for type and size, and another tenant can't open a document.
//
// The storage tests need MinIO (docker compose up minio minio-init) and
// S3_ENDPOINT (e.g. http://localhost:9000); without it they are skipped. The
// root login for the checks the app user may not do comes from
// S3_ADMIN_ACCESS_KEY_ID / S3_ADMIN_SECRET_ACCESS_KEY (default: compose root).

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { after, test } from 'node:test';

import { DeleteObjectCommand, GetBucketVersioningCommand, GetObjectLockConfigurationCommand, ListObjectVersionsCommand, PutObjectCommand } from '@aws-sdk/client-s3';

import { documentKey } from '../src/import/documents.js';
import { openDocument, storeDocument } from '../src/storage/documents.js';
import { checkUpload, UploadRejected } from '../src/storage/limits.js';
import { createStorage, storage } from '../src/storage/s3.js';
import { withTenant } from '../src/tx.js';
import { createTestDatabase, seedTwoOrgs, SKIP_WITHOUT_DB } from './helpers.js';

const SKIP_WITHOUT_STORAGE = SKIP_WITHOUT_DB || (process.env.S3_ENDPOINT ? false : 'set S3_ENDPOINT to run the object storage tests');

const root = createStorage({
  ...process.env,
  S3_ACCESS_KEY_ID: process.env.S3_ADMIN_ACCESS_KEY_ID ?? 'stockmind',
  S3_SECRET_ACCESS_KEY: process.env.S3_ADMIN_SECRET_ACCESS_KEY ?? 'stockmind-dev-secret',
});

// Close idle sockets so the test process can exit.
after(() => {
  root.client.destroy();
  storage().client.destroy();
});

// A one-page text PDF that pdfText reads as `text`.
function textPdf(text: string): Buffer {
  const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET\n`;
  return Buffer.from(
    [
      '%PDF-1.4',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
      '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
      `5 0 obj << /Length ${content.length} >>`,
      'stream',
      `${content}endstream`,
      'endobj',
      '%%EOF',
      '',
    ].join('\n'),
    'latin1'
  );
}

const readAll = async (body: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
};

const status = (code: number) => (err: unknown) => (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === code;

test('a bad type or size is rejected with a clear message', () => {
  assert.throws(() => checkUpload(new Uint8Array()), new UploadRejected('The file is empty.'));
  assert.throws(() => checkUpload(Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1')), new UploadRejected('This file type is not accepted. Allowed: PDF, XML, JPEG, PNG, HEIC, CSV, XLSX.'));
  assert.throws(() => checkUpload(Buffer.from('PK\x03\x04word/document.xml', 'latin1')), /not accepted/); // a .docx is a ZIP but not an XLSX
  const bigPdf = Buffer.alloc(5_000_001, 0x20);
  bigPdf.write('%PDF-1.4', 'latin1');
  assert.throws(() => checkUpload(bigPdf), new UploadRejected('The PDF file is too large: 5.0 MB, the limit is 5 MB.'));

  assert.equal(checkUpload(textPdf('x')).mediaType, 'application/pdf');
  assert.equal(checkUpload(Buffer.from('<?xml version="1.0"?><Invoice/>')).mediaType, 'application/xml');
  assert.equal(checkUpload(Buffer.from([0xff, 0xd8, 0xff, 0xe0])).mediaType, 'image/jpeg');
  assert.equal(checkUpload(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])).mediaType, 'image/png');
  assert.equal(checkUpload(Buffer.from('\x00\x00\x00\x18ftypheic', 'latin1')).mediaType, 'image/heic');
  assert.equal(checkUpload(Buffer.from('datum;iznos\n2026-11-26;175,00\n')).mediaType, 'text/csv');
  assert.equal(checkUpload(Buffer.from('PK\x03\x04[Content_Types].xml xl/workbook.xml', 'latin1')).mediaType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
});

test('a repeat upload is a no-op that returns the existing document', { skip: SKIP_WITHOUT_STORAGE }, async () => {
  const t = await createTestDatabase();
  try {
    const { a } = await seedTwoOrgs(t);
    const text = `Racun F-${randomUUID()}`;
    const bytes = textPdf(text);
    const input = { orgId: a.orgId, companyId: a.companyId, bytes, kind: 'invoice', channel: 'upload', receivedBy: a.userId } as const;

    const first = await withTenant(t.app, a.orgId, (trx) => storeDocument(trx, input));
    const again = await withTenant(t.app, a.orgId, (trx) => storeDocument(trx, input));
    assert.equal(first.created, true);
    assert.deepEqual(again, { ...first, created: false });

    await withTenant(t.app, a.orgId, async (trx) => {
      const rows = await trx.selectFrom('document').select('id').where('sha256', '=', first.sha256).execute();
      assert.deepEqual(rows, [{ id: first.id }]);
      const lines = await trx.selectFrom('document_text').select(['layer', 'line_no', 'text']).where('document_id', '=', first.id).execute();
      assert.deepEqual(lines, [{ layer: 'pdf_text', line_no: 1, text }]);
      const opened = await openDocument(trx, first.id);
      assert.ok(opened);
      assert.equal(opened.mediaType, 'application/pdf');
      assert.deepEqual(await readAll(opened.body), bytes);
    });
  } finally {
    await t.drop();
  }
});

test('the app user can neither replace nor delete a stored object', { skip: SKIP_WITHOUT_STORAGE }, async () => {
  const t = await createTestDatabase();
  try {
    const { a } = await seedTwoOrgs(t);
    const bytes = textPdf(`Racun F-${randomUUID()}`);
    const stored = await withTenant(t.app, a.orgId, (trx) => storeDocument(trx, { orgId: a.orgId, companyId: a.companyId, bytes, kind: 'invoice', channel: 'upload' }));
    const app = storage();
    const Key = documentKey(a.orgId, stored.sha256);

    // The bucket keeps versions and has object lock on (no retention yet, OQ-32).
    assert.equal((await root.client.send(new GetBucketVersioningCommand({ Bucket: root.bucket }))).Status, 'Enabled');
    assert.equal((await root.client.send(new GetObjectLockConfigurationCommand({ Bucket: root.bucket }))).ObjectLockConfiguration?.ObjectLockEnabled, 'Enabled');

    // A conditional write never replaces an existing object.
    await assert.rejects(app.client.send(new PutObjectCommand({ Bucket: app.bucket, Key, Body: Buffer.from('%PDF-forged'), IfNoneMatch: '*' })), status(412));

    // Deleting is denied, for the object and for its original version.
    const versions = await root.client.send(new ListObjectVersionsCommand({ Bucket: root.bucket, Prefix: Key }));
    const original = versions.Versions?.find((v) => v.Key === Key)?.VersionId;
    assert.ok(original);
    await assert.rejects(app.client.send(new DeleteObjectCommand({ Bucket: app.bucket, Key })), status(403));
    await assert.rejects(app.client.send(new DeleteObjectCommand({ Bucket: app.bucket, Key, VersionId: original })), status(403));

    // The row pins the version that was stored.
    const pinned = await withTenant(t.app, a.orgId, (trx) => trx.selectFrom('document').select('storage_version').where('id', '=', stored.id).executeTakeFirstOrThrow());
    assert.equal(pinned.storage_version, original);

    // A plain put only adds a version: openDocument still returns the original bytes.
    await app.client.send(new PutObjectCommand({ Bucket: app.bucket, Key, Body: Buffer.from('%PDF-forged') }));
    const opened = await withTenant(t.app, a.orgId, (trx) => openDocument(trx, stored.id));
    assert.ok(opened);
    assert.deepEqual(await readAll(opened.body), bytes);
  } finally {
    await t.drop();
  }
});

test("tenant B gets not found for tenant A's document", { skip: SKIP_WITHOUT_STORAGE }, async () => {
  const t = await createTestDatabase();
  try {
    const { a, b } = await seedTwoOrgs(t);
    const stored = await withTenant(t.app, a.orgId, (trx) =>
      storeDocument(trx, { orgId: a.orgId, companyId: a.companyId, bytes: textPdf(`Racun F-${randomUUID()}`), kind: 'invoice', channel: 'upload' })
    );
    const own = await withTenant(t.app, a.orgId, (trx) => openDocument(trx, stored.id));
    assert.ok(own);
    own.body.destroy();
    assert.equal(await withTenant(t.app, b.orgId, (trx) => openDocument(trx, stored.id)), null);
  } finally {
    await t.drop();
  }
});
