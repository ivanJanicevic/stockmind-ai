// Payloads of the AP pipeline jobs: ids, orgId and hashes only, never money
// (defineJob). Optional ids are null, not missing (send() takes plain JSON).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;

export interface ExtractInvoicePayload {
  orgId: string;
  documentId: string;
  correctsCaseId: string | null; // set when a person linked this document as the correction of a case
}

export interface ExtractNotePayload {
  orgId: string;
  documentId: string;
}

// After an invoice reading (extractionId null: the agent couldn't read it) or
// a confirmed receipt.
export type PairPayload =
  | { orgId: string; side: 'invoice'; documentId: string; extractionId: string | null; correctsCaseId: string | null }
  | { orgId: string; side: 'receipt'; receiptId: string };

// runId: the match run (check_result.match_run_id), new for every enqueue.
export interface MatchPayload {
  orgId: string;
  caseId: string;
  version: number;
  runId: string;
}

// Decides on match run runId. approvalId: decide again because of this approval.
export interface DecidePayload {
  orgId: string;
  caseId: string;
  version: number;
  runId: string;
  inputHash: string;
  approvalId: string | null;
}

// A held case's decided match run, for the claim and the hold explanation (E10-T5).
export interface HeldPayload {
  orgId: string;
  caseId: string;
  version: number;
  runId: string;
}

type Data = Record<string, unknown>;

function record(data: unknown, job: string): Data {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new TypeError(`${job}: the payload is not an object`);
  return data as Data;
}

function id(d: Data, key: string, job: string): string {
  const v = d[key];
  if (typeof v !== 'string' || !UUID.test(v)) throw new TypeError(`${job}: ${key} must be an id`);
  return v;
}

const idOrNull = (d: Data, key: string, job: string): string | null => (d[key] === null ? null : id(d, key, job));

function version(d: Data, job: string): number {
  const v = d.version;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new TypeError(`${job}: version must be a positive integer`);
  return v;
}

export function parseExtractInvoice(data: unknown): ExtractInvoicePayload {
  const d = record(data, 'extract invoice');
  return { orgId: id(d, 'orgId', 'extract invoice'), documentId: id(d, 'documentId', 'extract invoice'), correctsCaseId: idOrNull(d, 'correctsCaseId', 'extract invoice') };
}

export function parseExtractNote(data: unknown): ExtractNotePayload {
  const d = record(data, 'extract note');
  return { orgId: id(d, 'orgId', 'extract note'), documentId: id(d, 'documentId', 'extract note') };
}

export function parsePair(data: unknown): PairPayload {
  const d = record(data, 'case.pair');
  const orgId = id(d, 'orgId', 'case.pair');
  if (d.side === 'receipt') return { orgId, side: 'receipt', receiptId: id(d, 'receiptId', 'case.pair') };
  if (d.side !== 'invoice') throw new TypeError('case.pair: side must be invoice or receipt');
  return {
    orgId,
    side: 'invoice',
    documentId: id(d, 'documentId', 'case.pair'),
    extractionId: idOrNull(d, 'extractionId', 'case.pair'),
    correctsCaseId: idOrNull(d, 'correctsCaseId', 'case.pair'),
  };
}

export function parseMatch(data: unknown): MatchPayload {
  const d = record(data, 'case.match');
  return { orgId: id(d, 'orgId', 'case.match'), caseId: id(d, 'caseId', 'case.match'), version: version(d, 'case.match'), runId: id(d, 'runId', 'case.match') };
}

export function parseDecide(data: unknown): DecidePayload {
  const d = record(data, 'case.decide');
  if (typeof d.inputHash !== 'string' || !SHA256.test(d.inputHash)) throw new TypeError('case.decide: inputHash must be a sha256 hex');
  return {
    orgId: id(d, 'orgId', 'case.decide'),
    caseId: id(d, 'caseId', 'case.decide'),
    version: version(d, 'case.decide'),
    runId: id(d, 'runId', 'case.decide'),
    inputHash: d.inputHash,
    approvalId: idOrNull(d, 'approvalId', 'case.decide'),
  };
}

export function parseHeld(data: unknown, job: string): HeldPayload {
  const d = record(data, job);
  return { orgId: id(d, 'orgId', job), caseId: id(d, 'caseId', job), version: version(d, job), runId: id(d, 'runId', job) };
}
