// Registry entries for document storage (E03-T3). Both are rejected by the
// database before storage is touched, so the isolation suite runs them
// without MinIO: openDocument finds no row, storeDocument doesn't find the
// company under row-level security.

import { openDocument, storeDocument } from '../storage/documents.js';
import type { RepositoryEntry } from './index.js';

const PDF = Buffer.from('%PDF-1.4\n% isolation fixture\n%%EOF\n', 'latin1');

export const documentRepositories: RepositoryEntry[] = [
  { name: 'openDocument', kind: 'read', run: (trx, target) => openDocument(trx, target.documentId) },
  {
    name: 'storeDocument',
    kind: 'write',
    run: (trx, target) => storeDocument(trx, { orgId: target.orgId, companyId: target.companyId, bytes: PDF, kind: 'invoice', channel: 'upload', receivedBy: target.userId }),
  },
];
