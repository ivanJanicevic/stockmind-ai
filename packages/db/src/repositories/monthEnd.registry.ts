// Registry entries for the month-end checklist and the period lock (E11-T5).
// The other org's company isn't visible, so the reads find nothing; a close
// writes the other org's id and row-level security rejects it. reopenPeriod
// finds no open lock of the other org and changes nothing (null), so it is
// listed as a read.

import { buildChecklist } from '../../../domain/src/monthEnd.js';
import type { RepositoryEntry } from './index.js';
import { closePeriod, loadChecklist, loadMonthEndFacts, lockedPeriods, lockHistory, openLocks, reopenPeriod } from './monthEnd.js';

const EMPTY = buildChecklist({ period: '2026-11', asOf: '2026-12-01', locked: [], cases: [], missing: [], receiptsWithoutPhoto: [], pendingAccounts: [] });

export const monthEndRepositories: RepositoryEntry[] = [
  { name: 'loadMonthEndFacts', kind: 'read', run: (trx, t) => loadMonthEndFacts(trx, t.companyId, '2026-11', '2026-12-01') },
  { name: 'loadChecklist', kind: 'read', run: (trx, t) => loadChecklist(trx, t.companyId, '2026-11', '2026-12-01') },
  { name: 'openLocks', kind: 'read', run: (trx, t) => openLocks(trx, t.companyId) },
  { name: 'lockedPeriods', kind: 'read', run: (trx, t) => lockedPeriods(trx, t.companyId) },
  { name: 'lockHistory', kind: 'read', run: (trx, t) => lockHistory(trx, t.companyId, '2026-11') },
  { name: 'reopenPeriod', kind: 'read', run: (trx, t) => reopenPeriod(trx, { companyId: t.companyId, period: '2026-11', userId: t.userId, reason: 'isolation' }) },
  { name: 'closePeriod', kind: 'write', run: (trx, t) => closePeriod(trx, { orgId: t.orgId, companyId: t.companyId, period: '2026-11', userId: t.userId, checklist: EMPTY, reason: null }) },
];
