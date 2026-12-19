// The evidence behind an approval card (E12-T2), for anyone who may view the
// case (case.view):
//
//   GET /api/cases/:caseId/evidence     the case, its latest decision and the
//                                       checks of its latest match run, each
//                                       source with its formatRef label
//   GET /api/documents/:documentId/content  the stored original, streamed
//
// Nothing is recomputed: the checks are check_result rows of the case's
// current version, the reason is the decision_log row's policy snapshot.
// Every figure carries its sources (invariants.md #1). A case or document
// outside the actor's scope, or of another organization, is 404.
// Documents are streamed after the permission check (plan D5); a document
// row without a stored object (an import or seed) is 404 no_content.

import { Readable } from 'node:stream';

import { Hono } from 'hono';

import { formatRef, type SourceRef } from '../../../../packages/domain/src/sources.js';
import { sourceRefs } from '../../../../packages/db/src/codec.js';
import type { ApCaseState, DocumentKind } from '../../../../packages/db/src/schema.js';
import { openDocument } from '../../../../packages/db/src/storage/documents.js';
import { parseAccessSettings } from '../../../../packages/domain/src/access.js';
import { authMiddleware, type ApiEnv, type MiddlewareDeps } from '../middleware.js';
import { requirePermission, type ResourceResolver } from '../permissions.js';
import { caseParam } from './approvals.js';
import { caseRow, printed, quoteOf, type Figure } from './owner.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A source with the label reports and the dashboard print for it.
export interface Evidence {
  ref: SourceRef;
  label: string; // formatRef(ref)
  documentId: string | null;
  quote: string | null;
}

export interface EvidenceCheck {
  name: string;
  ok: boolean;
  blocking: boolean;
  detail: string;
  impact: string; // para
  sources: Evidence[];
}

export interface EvidenceDocument {
  id: string;
  kind: DocumentKind;
  number: string | null;
  mediaType: string;
  originalName: string | null;
}

export interface CaseEvidence {
  caseId: string;
  companyId: string;
  caseRef: string | null;
  supplier: string | null;
  invoiceNo: string | null;
  state: ApCaseState;
  version: number;
  amount: Figure | null;
  dueDate: { value: string; sources: SourceRef[] } | null;
  decision: { id: string; decision: string; reasons: string[]; limit: Figure | null } | null; // the latest for this version
  checks: EvidenceCheck[]; // the latest match run of this version, in its order
  documents: EvidenceDocument[]; // the invoice, then the delivery notes
}

const evidence = (ref: SourceRef): Evidence => ({ ref, label: formatRef(ref), documentId: ref.documentId ?? null, quote: ref.quote ?? null });

// The document named by :documentId, as a can() resource of its company.
const documentParam: ResourceResolver = async (c, tx) => {
  const id = c.req.param('documentId');
  if (!id || !UUID.test(id)) return null;
  const row = await tx
    .selectFrom('document as d')
    .innerJoin('company as co', (j) => j.onRef('co.org_id', '=', 'd.org_id').onRef('co.id', '=', 'd.company_id'))
    .select(['d.org_id', 'd.company_id', 'co.access_settings'])
    .where('d.id', '=', id)
    .executeTakeFirst();
  return row ? { orgId: row.org_id, companyId: row.company_id, access: parseAccessSettings(row.access_settings) } : null;
};

export function evidenceRoutes(deps: MiddlewareDeps): Hono<ApiEnv> {
  const routes = new Hono<ApiEnv>();
  const tenant = authMiddleware(deps, { tenant: true });

  routes.get('/api/cases/:caseId/evidence', tenant, requirePermission('case.view', caseParam), async (c) => {
    const tx = c.get('tx')!;
    const k = await tx
      .selectFrom('ap_case as k')
      .leftJoin('supplier as s', (j) => j.onRef('s.org_id', '=', 'k.org_id').onRef('s.id', '=', 'k.supplier_id'))
      .leftJoin('extraction as e', (j) => j.onRef('e.org_id', '=', 'k.org_id').onRef('e.id', '=', 'k.invoice_extraction_id'))
      .select(['k.id', 'k.company_id', 'k.case_ref', 'k.state', 'k.version', 'k.invoice_no', 'k.amount', 'k.due_date', 'k.invoice_document_id', 'k.receipt_id', 's.name as supplier_name', 'e.payload'])
      .where('k.id', '=', c.req.param('caseId'))
      .executeTakeFirstOrThrow();

    const last = await tx
      .selectFrom('decision_log')
      .select(['id', 'decision', 'reasons', 'policy'])
      .where('case_id', '=', k.id)
      .where('case_version', '=', k.version)
      .orderBy('decided_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    const limit = (last?.policy as { approvalLimitRsd?: unknown } | undefined)?.approvalLimitRsd;

    const rows = await tx
      .selectFrom('check_result')
      .select(['id', 'match_run_id', 'name', 'ok', 'blocking', 'detail', 'impact', 'sources'])
      .where('case_id', '=', k.id)
      .where('case_version', '=', k.version)
      .orderBy('created_at', 'desc')
      .orderBy('ordinal', 'asc')
      .orderBy('id', 'asc')
      .execute();
    const run = rows[0]?.match_run_id;
    const checks: EvidenceCheck[] = rows
      .filter((r) => r.match_run_id === run)
      .map((r) => ({ name: r.name, ok: r.ok, blocking: r.blocking, detail: r.detail, impact: r.impact.toString(), sources: sourceRefs(r.sources, `check_result ${r.id}`).map(evidence) }));

    // The invoice, then the delivery note of every receipt of the case.
    const receiptIds = [
      ...(k.receipt_id ? [k.receipt_id] : []),
      ...(await tx.selectFrom('ap_case_receipt').select('receipt_id').where('case_id', '=', k.id).orderBy('ordinal').execute()).map((r) => r.receipt_id),
    ];
    const noteIds = receiptIds.length
      ? (await tx.selectFrom('receipt').select(['id', 'delivery_note_document_id']).where('id', 'in', receiptIds).execute())
          .sort((a, b) => receiptIds.indexOf(a.id) - receiptIds.indexOf(b.id))
          .map((r) => r.delivery_note_document_id)
      : [];
    const documentIds = [...new Set([k.invoice_document_id, ...noteIds].filter((id): id is string => id !== null))];
    const docs = documentIds.length
      ? await tx.selectFrom('document').select(['id', 'kind', 'number', 'media_type', 'original_name']).where('id', 'in', documentIds).execute()
      : [];
    const documents: EvidenceDocument[] = documentIds.flatMap((id) => {
      const d = docs.find((x) => x.id === id);
      return d ? [{ id: d.id, kind: d.kind, number: d.number, mediaType: d.media_type, originalName: d.original_name }] : [];
    });

    const body: CaseEvidence = {
      caseId: k.id,
      companyId: k.company_id,
      caseRef: k.case_ref,
      supplier: k.supplier_name,
      invoiceNo: k.invoice_no,
      state: k.state,
      version: k.version,
      amount: k.amount === null ? null : { para: k.amount.toString(), sources: [caseRow(k.id, k.version), ...printed(k.invoice_document_id, quoteOf(k.payload, 'totalAmount'))] },
      dueDate: k.due_date === null ? null : { value: k.due_date, sources: [caseRow(k.id, k.version), ...printed(k.invoice_document_id, quoteOf(k.payload, 'dueDate'))] },
      decision: last
        ? {
            id: last.id,
            decision: last.decision,
            reasons: last.reasons,
            limit: typeof limit === 'bigint' ? { para: limit.toString(), sources: [{ locator: { kind: 'row', table: 'decision_log', id: last.id } }] } : null,
          }
        : null,
      checks,
      documents,
    };
    c.header('Cache-Control', 'no-store');
    return c.json(body);
  });

  routes.get('/api/documents/:documentId/content', tenant, requirePermission('case.view', documentParam), async (c) => {
    const tx = c.get('tx')!;
    const id = c.req.param('documentId');
    const row = await tx.selectFrom('document').select('storage_version').where('id', '=', id).executeTakeFirstOrThrow();
    if (row.storage_version === null) return c.json({ error: 'no_content' }, 404);
    const doc = await openDocument(tx, id);
    if (!doc) return c.json({ error: 'not_found' }, 404);
    const name = (doc.originalName ?? `${doc.id}`).replace(/[^\w.\- ]/g, '_');
    c.header('Content-Type', doc.mediaType);
    c.header('Content-Length', doc.sizeBytes.toString());
    c.header('Content-Disposition', `inline; filename="${name}"`);
    c.header('Cache-Control', 'private, no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(Readable.toWeb(doc.body) as unknown as ReadableStream);
  });

  return routes;
}
