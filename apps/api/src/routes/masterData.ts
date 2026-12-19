// Master data endpoints (E11-T4): the screens for what E07 creates. Every
// route is company-scoped (/api/companies/:companyId/...), runs in the tenant
// transaction (authMiddleware { tenant: true }) and checks can() through
// requirePermission on the company:
//   reads                         case.view
//   suppliers, items, mapping     supplier.edit
//   price lists                   price_list.edit
//   bank account confirm/reject   bank_account.confirm
// An entity named in the path must belong to the company in the path, or the
// answer is 404. The handlers only wrap the E07 repository functions: a human
// confirms, agents only propose (accounts seen on invoices, extracted price
// lists, item mapping proposals all wait here for a person).
//
// Changes that affect matching send their event in the same transaction:
// confirming a bank account goes through the worker's confirmAccount
// (supplierAccountConfirmed); a new price list, a price change and a
// confirmed price-list proposal send priceListChanged. Both re-match the
// supplier's open cases, so the API process must have pg-boss started
// (server.ts).
//
// A repository refusal (a plain Error: the proposer confirming their own
// account, a missing note, an unknown CSV column…) is answered 400
// { error: 'invalid', message }; the error is rethrown as an HTTPException,
// so the tenant transaction rolls back.
//
// Not built: the business-register prefill (OQ-26), Excel import (no
// library yet), scanned price lists (E09), supplier merge.

import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';

import { Decimal, parseSrDecimal } from '../../../../packages/domain/src/money.js';
import type { PriceTolerance } from '../../../../packages/domain/src/priceLists.js';
import type { SourceRef } from '../../../../packages/domain/src/sources.js';
import { can, type Action } from '../../../../packages/domain/src/access.js';
import { readPriceListCsv, type PriceListColumns } from '../../../../packages/db/src/import/priceLists.js';
import {
  confirmItemProposals,
  listItems,
  listOpenItemProposals,
  listSupplierItems,
  rejectItemProposals,
  updateItem,
  updateSupplierItem,
  type ItemPatch,
  type MappingDecision,
  type SupplierItemPatch,
} from '../../../../packages/db/src/repositories/items.js';
import { changePrice, createPriceList, priceListLinesOn } from '../../../../packages/db/src/repositories/priceLists.js';
import { confirmPriceListProposal, rejectPriceListProposal } from '../../../../packages/db/src/repositories/priceListProposals.js';
import {
  createSupplier,
  listSupplierAccounts,
  listSuppliers,
  rejectSupplierAccount,
  updateSupplier,
  type SupplierPatch,
} from '../../../../packages/db/src/repositories/suppliers.js';
import type { SupplierMatchType } from '../../../../packages/db/src/schema.js';
import { storeDocument } from '../../../../packages/db/src/storage/documents.js';
import { checkUpload, FILE_TYPES, UploadRejected } from '../../../../packages/db/src/storage/limits.js';
import { storage as defaultStorage, type Storage } from '../../../../packages/db/src/storage/s3.js';
import type { Tx } from '../../../../packages/db/src/tx.js';
import { priceListChanged } from '../../../worker/src/ap/events.js';
import { confirmAccount } from '../../../worker/src/suppliers.js';
import { authMiddleware, type ApiEnv, type MiddlewareDeps } from '../middleware.js';
import { actorOf, companyParam, requirePermission } from '../permissions.js';

export interface MasterDataDeps extends MiddlewareDeps {
  storage?: Storage; // where uploaded price lists go; the shared S3 client by default
}

type C = Context<ApiEnv>;

// ── Wire helpers ───────────────────────────────────────────────────────────

const fail = (status: 400 | 404 | 409, error: string, message?: string): never => {
  throw new HTTPException(status, { res: Response.json(message === undefined ? { error } : { error, message }, { status }) });
};
const bad = (message: string) => fail(400, 'invalid', message);
const notFound = () => fail(404, 'not_found');

// bigint (para) as a digit string; Decimals and Dates already have a JSON form.
const json = (c: C, value: unknown, status: 200 | 201 = 200) => {
  c.header('Cache-Control', 'no-store');
  return c.body(JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)), status, { 'Content-Type': 'application/json' });
};

// Runs a handler body; a repository refusal becomes a 400 (or 409 for a
// duplicate), any other error is rethrown. Either way the transaction rolls
// back.
async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    if (error instanceof UploadRejected) return fail(400, 'upload_rejected', error.message);
    const code = (error as { code?: unknown }).code;
    if (code === '23505') return fail(409, 'conflict', (error as Error).message);
    if (typeof code === 'string' && code.startsWith('23')) return bad((error as Error).message);
    if (error instanceof Error && code === undefined) return bad(error.message);
    throw error;
  }
}

const tx = (c: C): Tx => c.get('tx')!; // requirePermission already refused a request without one
const userId = (c: C) => c.get('principal').user.id;
const orgId = (c: C) => c.get('orgId')!;
const companyId = (c: C) => c.req.param('companyId')!;

async function body(c: C): Promise<Record<string, unknown>> {
  const value: unknown = await c.req.json().catch(() => null);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad('the body must be a JSON object');
  return value as Record<string, unknown>;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const str = (v: unknown, name: string): string => (typeof v === 'string' ? v : bad(`${name} must be a string`));
const optStr = (v: unknown, name: string): string | undefined => (v === undefined ? undefined : str(v, name));
// undefined: not given; null or "": cleared.
function nullableStr(v: unknown, name: string): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return str(v, name).trim() || null;
}
const day = (v: unknown, name: string): string => (typeof v === 'string' && ISO_DATE.test(v) ? v : bad(`${name} must be a date (YYYY-MM-DD)`));
const optDay = (v: unknown, name: string): string | undefined => (v === undefined || v === null || v === '' ? undefined : day(v, name));
const id = (v: unknown, name: string): string => (typeof v === 'string' && UUID.test(v) ? v : bad(`${name} must be an id`));
const bool = (v: unknown, name: string): boolean | undefined => (v === undefined ? undefined : typeof v === 'boolean' ? v : bad(`${name} must be true or false`));
const MATCH_TYPES: readonly SupplierMatchType[] = ['three_way', 'two_way_recurring'];
const matchType = (v: unknown): SupplierMatchType | undefined =>
  v === undefined ? undefined : MATCH_TYPES.includes(v as SupplierMatchType) ? (v as SupplierMatchType) : bad('matchType must be three_way or two_way_recurring');
const emails = (v: unknown): string[] | undefined =>
  v === undefined ? undefined : Array.isArray(v) && v.every((e) => typeof e === 'string') ? v.map((e: string) => e.trim()).filter(Boolean) : bad('emails must be a list of strings');

// A decimal as typed: "1.250,00" (Serbian, when it has a comma) or "1250.00".
function decimal(v: unknown, name: string): Decimal {
  const text = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  let d: Decimal;
  try {
    d = text.includes(',') ? parseSrDecimal(text) : new Decimal(text);
  } catch {
    return bad(`${name} must be a number`);
  }
  if (!d.isFinite() || d.isNegative()) return bad(`${name} must be a number that isn't negative`);
  return d;
}
const optDecimal = (v: unknown, name: string): Decimal | undefined => (v === undefined ? undefined : decimal(v, name));

// ── Ownership checks: the entity in the path belongs to the company ────────

async function supplierOf(c: C, supplierId: unknown) {
  if (typeof supplierId !== 'string' || !UUID.test(supplierId)) return notFound();
  const row = await tx(c).selectFrom('supplier').selectAll().where('id', '=', supplierId).where('company_id', '=', companyId(c)).executeTakeFirst();
  return row ?? notFound();
}

async function accountOf(c: C) {
  const accountId = c.req.param('accountId');
  if (!accountId || !UUID.test(accountId)) return notFound();
  const row = await tx(c)
    .selectFrom('supplier_bank_account as a')
    .innerJoin('supplier as s', 's.id', 'a.supplier_id')
    .select(['a.id', 'a.supplier_id'])
    .where('a.id', '=', accountId)
    .where('s.company_id', '=', companyId(c))
    .executeTakeFirst();
  return row ?? notFound();
}

// item, price_list_proposal and item_mapping_proposal carry company_id.
const OWNED = {
  item: (trx: Tx, rowId: string, co: string) => trx.selectFrom('item').select('id').where('id', '=', rowId).where('company_id', '=', co).executeTakeFirst(),
  price_list_proposal: (trx: Tx, rowId: string, co: string) =>
    trx.selectFrom('price_list_proposal').select('id').where('id', '=', rowId).where('company_id', '=', co).executeTakeFirst(),
  item_mapping_proposal: (trx: Tx, rowId: string, co: string) =>
    trx.selectFrom('item_mapping_proposal').select('id').where('id', '=', rowId).where('company_id', '=', co).executeTakeFirst(),
};

async function ownedRow(c: C, table: keyof typeof OWNED, rowId: unknown): Promise<string> {
  if (typeof rowId !== 'string' || !UUID.test(rowId)) return notFound();
  const row = await OWNED[table](tx(c), rowId, companyId(c));
  return row?.id ?? notFound();
}

// ── Evidence: the documents and people a row cites ─────────────────────────

interface DocumentRef {
  id: string;
  name: string;
  kind: string;
}

async function documentsById(trx: Tx, ids: (string | null | undefined)[]): Promise<Map<string, DocumentRef>> {
  const wanted = [...new Set(ids.filter((x): x is string => typeof x === 'string' && UUID.test(x)))];
  if (!wanted.length) return new Map();
  const rows = await trx.selectFrom('document').select(['id', 'original_name', 'number', 'kind']).where('id', 'in', wanted).execute();
  return new Map(rows.map((d) => [d.id, { id: d.id, name: d.original_name ?? d.number ?? d.id, kind: d.kind }]));
}

async function userNames(trx: Tx, ids: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((x): x is string => x !== null))];
  if (!wanted.length) return new Map();
  const rows = await trx.selectFrom('app_user').select(['id', 'display_name', 'email']).where('id', 'in', wanted).execute();
  return new Map(rows.map((u) => [u.id, u.display_name || u.email]));
}

const docOf = (docs: Map<string, DocumentRef>, source: SourceRef | null | undefined) => (source?.documentId ? (docs.get(source.documentId) ?? null) : null);

// ── CSV upload ─────────────────────────────────────────────────────────────

const DELIMITERS = new Set([';', ',', '\t']);

interface CsvUpload {
  fileName: string;
  bytes: Uint8Array;
  text: string;
  delimiter: string;
  header: string[];
  columns: PriceListColumns | null;
  fields: Record<string, unknown>;
}

// multipart/form-data: file, delimiter (default ';'), columns (JSON
// { supplierCode, unitPrice, vatRate }: header names), and the import fields.
async function csvUpload(c: C): Promise<CsvUpload> {
  const form = await c.req.parseBody().catch(() => bad('the body must be multipart/form-data'));
  const file = form.file;
  if (!(file instanceof File)) return bad('file is required');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (checkUpload(bytes) !== FILE_TYPES.csv) return bad('a price list import takes a CSV file (Excel is not supported yet)');
  const text = new TextDecoder().decode(bytes); // drops a UTF-8 BOM
  const delimiter = typeof form.delimiter === 'string' && form.delimiter !== '' ? form.delimiter : ';';
  if (!DELIMITERS.has(delimiter)) bad('delimiter must be ";", "," or a tab');
  const header = (text.replace(/\r/g, '').split('\n')[0] ?? '').split(delimiter).map((h) => h.trim());
  let columns: PriceListColumns | null = null;
  if (typeof form.columns === 'string' && form.columns !== '') {
    let raw: unknown;
    try {
      raw = JSON.parse(form.columns);
    } catch {
      return bad('columns must be JSON');
    }
    const m = (raw ?? {}) as Record<string, unknown>;
    columns = { supplierCode: str(m.supplierCode, 'columns.supplierCode'), unitPrice: str(m.unitPrice, 'columns.unitPrice'), vatRate: str(m.vatRate, 'columns.vatRate') };
  }
  return { fileName: file.name, bytes, text, delimiter, header, columns, fields: form };
}

// ── Routes ─────────────────────────────────────────────────────────────────

const PERMISSIONS = { supplierEdit: 'supplier.edit', priceListEdit: 'price_list.edit', bankAccountConfirm: 'bank_account.confirm' } as const satisfies Record<string, Action>;

export function masterDataRoutes(deps: MasterDataDeps): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const tenant = authMiddleware(deps, { tenant: true });
  const company = companyParam();
  const may = (action: Action) => requirePermission(action, company);
  const base = '/api/companies/:companyId';
  const files = () => deps.storage ?? defaultStorage();

  // What the screens may offer (the API checks again on every action).
  app.get(`${base}/master-data/permissions`, tenant, may('case.view'), async (c) => {
    const actor = await actorOf(c, tx(c));
    const resource = (await company(c, tx(c)))!;
    const flags = Object.fromEntries(Object.entries(PERMISSIONS).map(([k, action]) => [k, can(actor, action, resource)]));
    return json(c, { userId: userId(c), ...flags });
  });

  // ── Suppliers ──

  app.get(`${base}/suppliers`, tenant, may('case.view'), async (c) => json(c, { suppliers: await listSuppliers(tx(c), companyId(c)) }));

  app.post(`${base}/suppliers`, tenant, may('supplier.edit'), async (c) => {
    const b = await body(c);
    return guard(async () => {
      const row = await createSupplier(tx(c), { userId: userId(c) }, {
        companyId: companyId(c),
        name: str(b.name, 'name'),
        pib: str(b.pib, 'pib'),
        mb: nullableStr(b.mb, 'mb') ?? null,
        address: nullableStr(b.address, 'address') ?? null,
        emails: emails(b.emails) ?? [],
        phone: nullableStr(b.phone, 'phone') ?? null,
        ...(b.matchType !== undefined && { matchType: matchType(b.matchType)! }),
        validFrom: day(b.validFrom, 'validFrom'),
      });
      return json(c, { supplier: row }, 201);
    });
  });

  app.patch(`${base}/suppliers/:supplierId`, tenant, may('supplier.edit'), async (c) => {
    const supplier = await supplierOf(c, c.req.param('supplierId'));
    const b = await body(c);
    const patch: SupplierPatch = {};
    const name = optStr(b.name, 'name');
    if (name !== undefined) patch.name = name;
    const mb = nullableStr(b.mb, 'mb');
    if (mb !== undefined) patch.mb = mb;
    const address = nullableStr(b.address, 'address');
    if (address !== undefined) patch.address = address;
    const list = emails(b.emails);
    if (list !== undefined) patch.emails = list;
    const phone = nullableStr(b.phone, 'phone');
    if (phone !== undefined) patch.phone = phone;
    const type = matchType(b.matchType);
    if (type !== undefined) patch.matchType = type;
    if (b.validTo !== undefined) patch.validTo = b.validTo === null ? null : day(b.validTo, 'validTo');
    return guard(async () => json(c, { supplier: await updateSupplier(tx(c), { userId: userId(c) }, supplier.id, patch) }));
  });

  // ── Bank accounts ──

  // Every account of the company's suppliers with its status and history:
  // where it was seen (the source and its document), who entered it, who
  // confirmed or rejected it, when and how.
  app.get(`${base}/supplier-accounts`, tenant, may('case.view'), async (c) => {
    const trx = tx(c);
    const suppliers = await listSuppliers(trx, companyId(c));
    const accounts = (await Promise.all(suppliers.map(async (s) => (await listSupplierAccounts(trx, s.id)).map((a) => ({ a, s }))))).flat();
    const docs = await documentsById(trx, accounts.map(({ a }) => a.source?.documentId));
    const names = await userNames(trx, accounts.flatMap(({ a }) => [a.proposed_by, a.verified_by]));
    return json(c, {
      accounts: accounts.map(({ a, s }) => ({
        id: a.id,
        supplierId: s.id,
        supplierName: s.name,
        supplierPib: s.pib,
        accountNumber: a.account_number,
        bankName: a.bank_name,
        status: a.status,
        source: a.source,
        document: docOf(docs, a.source),
        proposedBy: a.proposed_by,
        proposedByName: a.proposed_by ? (names.get(a.proposed_by) ?? null) : null,
        verifiedBy: a.verified_by,
        verifiedByName: a.verified_by ? (names.get(a.verified_by) ?? null) : null,
        verifiedAt: a.verified_at,
        note: a.verification_note,
        validFrom: a.valid_from,
        createdAt: a.created_at,
      })),
    });
  });

  // A different person than the one who entered it, with a note on how it was
  // checked with the supplier. Re-matches the supplier's open cases.
  app.post(`${base}/supplier-accounts/:accountId/confirm`, tenant, may('bank_account.confirm'), async (c) => {
    const account = await accountOf(c);
    const b = await body(c);
    const note = str(b.note ?? '', 'note');
    return guard(async () => {
      const matchJobIds = await confirmAccount(tx(c), { orgId: orgId(c), accountId: account.id, userId: userId(c), note });
      return json(c, { accountId: account.id, status: 'confirmed', matchJobIds });
    });
  });

  app.post(`${base}/supplier-accounts/:accountId/reject`, tenant, may('bank_account.confirm'), async (c) => {
    const account = await accountOf(c);
    const b = await body(c);
    const reason = str(b.reason ?? '', 'reason');
    return guard(async () => {
      await rejectSupplierAccount(tx(c), { userId: userId(c) }, account.id, reason);
      return json(c, { accountId: account.id, status: 'rejected' });
    });
  });

  // ── Price lists ──

  app.get(`${base}/price-lists`, tenant, may('case.view'), async (c) => {
    const trx = tx(c);
    const rows = await trx
      .selectFrom('price_list as pl')
      .innerJoin('supplier as s', 's.id', 'pl.supplier_id')
      .select(['pl.id', 'pl.supplier_id', 's.name as supplier_name', 'pl.name', 'pl.valid_from', 'pl.valid_to', 'pl.version', 'pl.document_id'])
      .where('pl.company_id', '=', companyId(c))
      .orderBy('s.name')
      .orderBy('pl.valid_from', 'desc')
      .orderBy('pl.id')
      .execute();
    const docs = await documentsById(trx, rows.map((r) => r.document_id));
    return json(c, {
      priceLists: rows.map((r) => ({
        id: r.id,
        supplierId: r.supplier_id,
        supplierName: r.supplier_name,
        name: r.name,
        validFrom: r.valid_from,
        validTo: r.valid_to,
        version: r.version,
        document: r.document_id ? (docs.get(r.document_id) ?? null) : null,
      })),
    });
  });

  // The supplier's lines in force on ?date= (priceListLinesOn), each with where
  // its price came from. hasPriceList false: the match falls back to the
  // purchase register for this supplier.
  app.get(`${base}/price-lists/lines`, tenant, may('case.view'), async (c) => {
    const supplier = await supplierOf(c, c.req.query('supplierId'));
    const date = day(c.req.query('date'), 'date');
    const trx = tx(c);
    const lines = await priceListLinesOn(trx, supplier.id, date);
    const ids = (lines ?? []).map((l) => (l.source.locator.kind === 'row' ? l.source.locator.id : '')).filter(Boolean);
    const stored = ids.length ? await trx.selectFrom('price_list_line').select(['id', 'source']).where('id', 'in', ids).execute() : [];
    const sources = new Map(stored.map((r) => [r.id, r.source]));
    const docs = await documentsById(trx, stored.map((r) => r.source?.documentId));
    return json(c, {
      hasPriceList: lines !== null,
      lines: (lines ?? []).map((l) => {
        const lineId = l.source.locator.kind === 'row' ? l.source.locator.id : '';
        const source = sources.get(lineId) ?? null;
        return {
          id: lineId,
          supplierCode: l.supplierCode,
          price: l.price,
          vatRate: l.vatRate,
          validFrom: l.validFrom,
          validTo: l.validTo,
          tolerance: (l.tolerance ?? null) as PriceTolerance | null,
          source,
          document: docOf(docs, source),
        };
      }),
    });
  });

  // One code's price from a day on (changePrice), typed by a person.
  app.post(`${base}/price-lists/changes`, tenant, may('price_list.edit'), async (c) => {
    const b = await body(c);
    const supplier = await supplierOf(c, b.supplierId);
    const source: SourceRef = { locator: { kind: 'user', userId: userId(c), at: new Date().toISOString() } };
    return guard(async () => {
      const lineId = await changePrice(
        tx(c),
        {
          supplierId: supplier.id,
          supplierCode: str(b.supplierCode, 'supplierCode').trim(),
          unitPrice: decimal(b.unitPrice, 'unitPrice'),
          vatRate: decimal(b.vatRate, 'vatRate').toNumber(),
          validFrom: day(b.validFrom, 'validFrom'),
          source,
        },
        { userId: userId(c) }
      );
      const matchJobIds = await priceListChanged(tx(c), { orgId: orgId(c), supplierId: supplier.id });
      return json(c, { lineId, matchJobIds }, 201);
    });
  });

  // Step 1 of the import: the header, and with a column mapping the lines it
  // would import, each quoting its CSV line. Nothing is stored.
  app.post(`${base}/price-lists/csv/preview`, tenant, may('price_list.edit'), async (c) =>
    guard(async () => {
      const upload = await csvUpload(c);
      const lines = upload.columns ? readPriceListCsv(upload.text, upload.columns, '', upload.delimiter) : null;
      return json(c, {
        header: upload.header,
        lines: lines?.map((l) => ({ supplierCode: l.supplierCode, unitPrice: l.unitPrice, vatRate: l.vatRate, line: l.source?.locator.kind === 'line' ? l.source.locator.n : 0, quote: l.source?.quote ?? '' })) ?? null,
      });
    })
  );

  // Step 2: stores the CSV as the price list's document, reads it with the
  // person's column mapping, creates the price list (each line citing its
  // CSV line) and re-matches the supplier's open cases.
  app.post(`${base}/price-lists/csv`, tenant, may('price_list.edit'), async (c) =>
    guard(async () => {
      const upload = await csvUpload(c);
      if (!upload.columns) return bad('columns are required');
      const f = upload.fields;
      const supplier = await supplierOf(c, f.supplierId);
      const name = str(f.name, 'name').trim();
      if (!name) return bad('a price list needs a name');
      const validFrom = day(f.validFrom, 'validFrom');
      const validTo = optDay(f.validTo, 'validTo');
      const trx = tx(c);
      const doc = await storeDocument(
        trx,
        { orgId: orgId(c), companyId: companyId(c), bytes: upload.bytes, kind: 'price_list', channel: 'upload', receivedBy: userId(c), originalName: upload.fileName },
        files()
      );
      const lines = readPriceListCsv(upload.text, upload.columns, doc.id, upload.delimiter);
      if (!lines.length) return bad('the CSV has no lines with a supplier code');
      const priceListId = await createPriceList(
        trx,
        { orgId: orgId(c), companyId: companyId(c) },
        { supplierId: supplier.id, name, validFrom, ...(validTo !== undefined && { validTo }), documentId: doc.id, lines },
        { userId: userId(c) }
      );
      const matchJobIds = await priceListChanged(trx, { orgId: orgId(c), supplierId: supplier.id });
      return json(c, { priceListId, documentId: doc.id, lines: lines.length, matchJobIds }, 201);
    })
  );

  // Extracted price lists (E07-T6) waiting for a person: every row with its
  // quotes and the problems code found.
  app.get(`${base}/price-list-proposals`, tenant, may('case.view'), async (c) => {
    const trx = tx(c);
    const rows = await trx
      .selectFrom('price_list_proposal as p')
      .innerJoin('supplier as s', 's.id', 'p.supplier_id')
      .select(['p.id', 'p.supplier_id', 's.name as supplier_name', 'p.document_id', 'p.rows', 'p.created_at'])
      .where('p.company_id', '=', companyId(c))
      .where('p.status', '=', 'open')
      .orderBy('p.created_at')
      .orderBy('p.id')
      .execute();
    const docs = await documentsById(trx, rows.map((r) => r.document_id));
    return json(c, {
      proposals: rows.map((r) => ({
        id: r.id,
        supplierId: r.supplier_id,
        supplierName: r.supplier_name,
        document: docs.get(r.document_id) ?? { id: r.document_id, name: r.document_id, kind: 'price_list' },
        createdAt: r.created_at,
        rows: r.rows,
      })),
    });
  });

  app.post(`${base}/price-list-proposals/:proposalId/confirm`, tenant, may('price_list.edit'), async (c) => {
    const proposalId = await ownedRow(c, 'price_list_proposal', c.req.param('proposalId'));
    const b = await body(c);
    const rows = Array.isArray(b.rows) && b.rows.every((i) => Number.isInteger(i) && (i as number) >= 0) ? (b.rows as number[]) : bad('rows must be a list of row indexes');
    const validTo = optDay(b.validTo, 'validTo');
    return guard(async () => {
      const trx = tx(c);
      const priceListId = await confirmPriceListProposal(trx, { userId: userId(c) }, {
        proposalId,
        name: str(b.name, 'name').trim() || bad('a price list needs a name'),
        validFrom: day(b.validFrom, 'validFrom'),
        ...(validTo !== undefined && { validTo }),
        rows,
      });
      const { supplier_id } = await trx.selectFrom('price_list_proposal').select('supplier_id').where('id', '=', proposalId).executeTakeFirstOrThrow();
      const matchJobIds = await priceListChanged(trx, { orgId: orgId(c), supplierId: supplier_id });
      return json(c, { priceListId, matchJobIds }, 201);
    });
  });

  app.post(`${base}/price-list-proposals/:proposalId/reject`, tenant, may('price_list.edit'), async (c) => {
    const proposalId = await ownedRow(c, 'price_list_proposal', c.req.param('proposalId'));
    return guard(async () => {
      await rejectPriceListProposal(tx(c), { userId: userId(c) }, proposalId);
      return json(c, { proposalId, status: 'rejected' });
    });
  });

  // ── Items, supplier items, mapping ──

  app.get(`${base}/items`, tenant, may('case.view'), async (c) => json(c, { items: await listItems(tx(c), companyId(c)) }));

  app.patch(`${base}/items/:itemId`, tenant, may('supplier.edit'), async (c) => {
    const itemId = await ownedRow(c, 'item', c.req.param('itemId'));
    const b = await body(c);
    const patch: ItemPatch = {};
    const name = optStr(b.name, 'name');
    if (name !== undefined) patch.name = name.trim() || bad('an item needs a name');
    const noteName = nullableStr(b.noteName, 'noteName');
    if (noteName !== undefined) patch.noteName = noteName;
    const unit = optStr(b.unit, 'unit');
    if (unit !== undefined) patch.unit = unit.trim() || bad('an item needs a unit');
    const recipeUnit = optStr(b.recipeUnit, 'recipeUnit');
    if (recipeUnit !== undefined) patch.recipeUnit = recipeUnit.trim() || bad('an item needs a recipe unit');
    const recipeFactor = optDecimal(b.recipeFactor, 'recipeFactor');
    if (recipeFactor !== undefined) patch.recipeFactor = recipeFactor;
    if (b.vatRate !== undefined) patch.vatRate = b.vatRate === null || b.vatRate === '' ? null : decimal(b.vatRate, 'vatRate');
    const perishable = bool(b.perishable, 'perishable');
    if (perishable !== undefined) patch.perishable = perishable;
    const tracksExpiry = bool(b.tracksExpiry, 'tracksExpiry');
    if (tracksExpiry !== undefined) patch.tracksExpiry = tracksExpiry;
    return guard(async () => json(c, { item: await updateItem(tx(c), { userId: userId(c) }, itemId, patch) }));
  });

  app.get(`${base}/supplier-items`, tenant, may('case.view'), async (c) => {
    const trx = tx(c);
    const suppliers = await listSuppliers(trx, companyId(c));
    const rows = (await Promise.all(suppliers.map(async (s) => (await listSupplierItems(trx, s.id)).map((si) => ({ ...si, supplierName: s.name }))))).flat();
    return json(c, { supplierItems: rows });
  });

  app.patch(`${base}/supplier-items/:supplierItemId`, tenant, may('supplier.edit'), async (c) => {
    const supplierItemId = c.req.param('supplierItemId');
    if (!UUID.test(supplierItemId)) return notFound();
    const owned = await tx(c)
      .selectFrom('supplier_item as si')
      .innerJoin('supplier as s', 's.id', 'si.supplier_id')
      .select('si.id')
      .where('si.id', '=', supplierItemId)
      .where('s.company_id', '=', companyId(c))
      .executeTakeFirst();
    if (!owned) return notFound();
    const b = await body(c);
    const patch: SupplierItemPatch = {};
    if (b.itemId !== undefined) patch.itemId = id(b.itemId, 'itemId');
    const name = optStr(b.name, 'name');
    if (name !== undefined) patch.name = name.trim() || bad('a supplier item needs a name');
    const unit = optStr(b.unit, 'unit');
    if (unit !== undefined) patch.unit = unit.trim() || bad('a supplier item needs a unit');
    const factor = optDecimal(b.factor, 'factor');
    if (factor !== undefined) patch.factor = factor.isZero() ? bad('factor must be above zero') : factor;
    return guard(async () => json(c, { supplierItem: await updateSupplierItem(tx(c), { userId: userId(c) }, owned.id, patch) }));
  });

  // Open mapping proposals: the printed line and where it is (evidence), the
  // agent's proposed item with its quote and confidence, or a name + unit
  // candidate. Nothing is applied until a person confirms.
  app.get(`${base}/item-proposals`, tenant, may('case.view'), async (c) => {
    const trx = tx(c);
    const rows = await listOpenItemProposals(trx, companyId(c));
    const suppliers = new Map((await listSuppliers(trx, companyId(c))).map((s) => [s.id, s.name]));
    const docs = await documentsById(trx, rows.map((r) => r.source.documentId));
    return json(c, {
      proposals: rows.map((r) => ({
        id: r.id,
        supplierId: r.supplier_id,
        supplierName: suppliers.get(r.supplier_id) ?? null,
        supplierCode: r.supplier_code,
        name: r.supplier_name,
        unit: r.unit,
        lineText: r.line_text,
        source: r.source,
        document: docOf(docs, r.source),
        candidateSupplierItemId: r.candidate_supplier_item_id,
        proposedItemId: r.proposed_item_id,
        confidence: r.confidence,
        quote: r.quote,
        byAgent: r.agent_call_id !== null,
        createdAt: r.created_at,
      })),
    });
  });

  // Bulk confirm: [{ proposalId, itemId, factor, validFrom }].
  app.post(`${base}/item-proposals/confirm`, tenant, may('supplier.edit'), async (c) => {
    const b = await body(c);
    if (!Array.isArray(b.decisions) || b.decisions.length === 0) return bad('decisions must be a non-empty list');
    const decisions: MappingDecision[] = [];
    for (const [i, raw] of (b.decisions as unknown[]).entries()) {
      const d = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
      const factor = decimal(d.factor, `decisions[${i}].factor`);
      if (factor.isZero()) bad(`decisions[${i}].factor must be above zero`);
      decisions.push({
        proposalId: await ownedRow(c, 'item_mapping_proposal', d.proposalId),
        itemId: id(d.itemId, `decisions[${i}].itemId`),
        factor,
        validFrom: day(d.validFrom, `decisions[${i}].validFrom`),
      });
    }
    return guard(async () => json(c, { results: await confirmItemProposals(tx(c), { userId: userId(c) }, decisions) }));
  });

  app.post(`${base}/item-proposals/reject`, tenant, may('supplier.edit'), async (c) => {
    const b = await body(c);
    if (!Array.isArray(b.ids) || b.ids.length === 0) return bad('ids must be a non-empty list');
    const ids: string[] = [];
    for (const raw of b.ids as unknown[]) ids.push(await ownedRow(c, 'item_mapping_proposal', raw));
    return guard(async () => {
      await rejectItemProposals(tx(c), { userId: userId(c) }, ids);
      return json(c, { rejected: ids });
    });
  });

  return app;
}
