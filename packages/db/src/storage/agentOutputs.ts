// Raw agent outputs (E02-T4): the full answer text of every successful
// provider call, so "why was this held?" can be answered months later with
// what the model actually said. Stored like documents (storage/documents.ts):
// in the locked, versioned bucket, written with If-None-Match: * so an object
// is never replaced, and the row pins the object's version, so a later put to
// the key can't change what is read back. One object per attempt, under
// org/<orgId>/agent_call/<callId>/<attempt>: a taken-over attempt writes its
// own key and never meets the earlier one's.
//
// Raw outputs can contain personal data (sole-trader or staff names), so they
// get the same protection as documents. TODO(OQ-32): no retention period yet
// (E06-T4), the same as for documents.

import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

import type { Tx } from '../tx.js';
import { storage, type Storage } from './s3.js';

export const agentOutputKey = (orgId: string, callId: string, attempt: number) => `org/${orgId}/agent_call/${callId}/${attempt}`;

export interface StoredAgentOutput {
  key: string;
  version: string;
}

// Called after the provider answered and before the result is recorded (no
// transaction is open then, apps/worker callAgent). A 412 means this attempt's
// key was written already, which only another writer could have done, so it
// fails rather than trusting that object.
export async function storeAgentOutput(orgId: string, callId: string, attempt: number, raw: string, s3: Storage = storage()): Promise<StoredAgentOutput> {
  const key = agentOutputKey(orgId, callId, attempt);
  const res = await s3.client.send(
    new PutObjectCommand({ Bucket: s3.bucket, Key: key, Body: Buffer.from(raw, 'utf8'), ContentType: 'text/plain; charset=utf-8', IfNoneMatch: '*' })
  );
  if (!res.VersionId) throw new Error(`object ${key} has no version id: the bucket must keep versions`);
  return { key, version: res.VersionId };
}

// The raw answer of an agent call, read from the version pinned in its row.
// null when the row isn't visible (another organization, under row-level
// security) or the call has no stored output (reserved or failed). Support
// tooling opens any organization's calls through withAdmin.
export async function openAgentOutput(trx: Tx, callId: string, s3: Storage = storage()): Promise<string | null> {
  const row = await trx.selectFrom('agent_call').select(['output_storage_key', 'output_storage_version']).where('id', '=', callId).executeTakeFirst();
  if (!row?.output_storage_key || !row.output_storage_version) return null;
  const res = await s3.client.send(new GetObjectCommand({ Bucket: s3.bucket, Key: row.output_storage_key, VersionId: row.output_storage_version }));
  if (!res.Body) throw new Error(`agent call ${callId}: object ${row.output_storage_key} has no body`);
  return res.Body.transformToString('utf-8');
}
