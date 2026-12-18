// Seeds the demo tenant "Plava Šolja" (synthetic data, RSD) through the same
// import code real tenants use (packages/db/src/import), with the fixture
// row mappers of src/data/load.ts:
//   organization, company + bank account, location, users and memberships;
//   suppliers, catalogue, recipes, planning parameters (labelled synthetic);
//   the POS export, purchase register and operating costs as documents + rows;
//   the 7 invoice / delivery-note pairs: documents, text layers, manual
//   extractions (test/ideal.ts), confirmed receipts and their ap_case rows.
// Document bytes are not uploaded to object storage here (E03-T3).
// Not financial advice: decision support on synthetic data.
//
//   npm run db:seed:demo     (DATABASE_URL = the app login, DATABASE_ADMIN_URL =
//                             a login that may SET ROLE stockmind_support;
//                             run db:migrate first)

import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FILES, MATCH_DEFAULTS, ref, toMinor, verifyInvoice, verifyNote, type Policy } from '../packages/domain/src/index.js';
import { adminUrl, createDb, type Db } from '../packages/db/src/client.js';
import {
  confirmReceipt,
  createApCase,
  createReceipt,
  importCatalog,
  importCompany,
  importOperatingCosts,
  importPlanningParams,
  importPosExport,
  importPurchaseRegister,
  importSuppliers,
  insertDocument,
  insertDocumentText,
  insertExtraction,
  type CompanyScope,
} from '../packages/db/src/import/index.js';
import { withAdmin, withTenant } from '../packages/db/src/tx.js';
import { DATA_DIR, loadCases, loadCosts, loadMaster, loadPlanningParams, loadProducts, loadPurchases, loadRecipes, loadSales } from '../src/data/load.js';
import { idealInvoice, idealNote } from '../test/ideal.js';

export const DEMO_ORG_ID = '00000000-0000-4000-8000-00000000d001';
const VALID_FROM = '2026-10-01'; // the first month in troskovi.csv
const POLICY: Policy = { approvalLimitRsd: toMinor(50_000), ...MATCH_DEFAULTS }; // DEFAULT_APPROVAL_LIMIT_RSD

const bytes = (file: string) => readFileSync(DATA_DIR + file);

export interface DemoTenant {
  orgId: string;
  companyId: string;
  locationId: string;
  ownerId: string;
  receiverId: string;
  caseIds: Map<string, string>; // "04" → ap_case id (empty with readings: false)
  documents: Map<string, { invoice: string; note: string }>; // "04" → the pair's document ids
}

export interface SeedOptions {
  // false: only the documents and their text layers; no readings, receipts or
  // cases (the AP pipeline makes them, apps/worker/test/pipeline.test.ts).
  readings?: boolean;
}

// The organization and the users are created as support first (the app role
// may not create either, migration 0010; signup is E04), the rest as the app
// role. If the second step fails, the organization stays: recreate the
// database to seed again.
export async function seedDemo(db: Db, admin: Db, { readings = true }: SeedOptions = {}): Promise<DemoTenant> {
  const orgId = DEMO_ORG_ID;
  const { owner, receiver } = await withAdmin(admin, async (trx) => {
    if (await trx.selectFrom('organization').select('id').where('id', '=', DEMO_ORG_ID).executeTakeFirst()) {
      throw new Error('the demo tenant is already seeded; recreate the database to seed it again');
    }
    await trx.insertInto('organization').values({ id: orgId, name: 'Kafe „Plava Šolja“ (izmišljeno)', kind: 'direct' }).execute();
    const user = async (email: string, name: string) =>
      (await trx.insertInto('app_user').values({ email, display_name: name }).returning('id').executeTakeFirstOrThrow()).id;
    return { owner: await user('vlasnik@plavasolja.example', 'Vlasnik (demo)'), receiver: await user('sank@plavasolja.example', 'Šanker (demo)') };
  });

  return withTenant(db, DEMO_ORG_ID, async (trx) => {
    const master = loadMaster();
    const masterRef = ref(FILES.suppliers);
    const companyId = await importCompany(trx, orgId, {
      payer: master.platilac,
      vatPayer: true,
      policy: POLICY,
      validFrom: VALID_FROM,
      accountStatus: 'confirmed',
      source: masterRef,
    });
    const scope: CompanyScope = { orgId, companyId };
    const { id: locationId } = await trx
      .insertInto('location')
      .values({ org_id: orgId, company_id: companyId, name: 'Plava Šolja', day_cutoff: '00:00' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx.insertInto('company_membership').values({ org_id: orgId, company_id: companyId, user_id: owner, role: 'client_owner' }).execute();
    await trx.insertInto('location_membership').values({ org_id: orgId, location_id: locationId, user_id: receiver, role: 'receiver' }).execute();

    // The supplier master is synthetic and was checked when the dataset was made.
    const suppliers = await importSuppliers(trx, scope, master.dobavljaci, { validFrom: VALID_FROM, accountStatus: 'confirmed', source: masterRef });

    const purchases = loadPurchases();
    const catalog = await importCatalog(trx, scope, { products: loadProducts(), ...loadRecipes(purchases), purchases }, suppliers.byName, VALID_FROM);
    const planning = loadPlanningParams();
    if (planning) {
      if (!planning.synthetic) throw new Error(`${FILES.planning} must be labelled synthetic`);
      await importPlanningParams(trx, scope, planning, suppliers.byName, 'synthetic', VALID_FROM);
    }

    const csv = async (file: string, kind: 'pos_export' | 'purchase_register' | 'cost_export') =>
      insertDocument(trx, scope, { kind, channel: 'upload', bytes: bytes(file), mediaType: 'text/csv', originalName: file, receivedBy: owner });
    const sales = loadSales({ id: locationId, dayCutoff: '00:00' });
    await importPosExport(trx, { ...scope, locationId }, await csv(FILES.sales, 'pos_export'), sales, catalog.productIds, owner);
    await importPurchaseRegister(trx, scope, await csv(FILES.purchases, 'purchase_register'), purchases, suppliers.byName);
    await importOperatingCosts(trx, scope, await csv(FILES.costs, 'cost_export'), loadCosts());

    const caseIds = new Map<string, string>();
    const documents = new Map<string, { invoice: string; note: string }>();
    for (const c of loadCases(readdirSync(DATA_DIR + 'text'))) {
      const invoice = idealInvoice(c.invoiceText);
      const note = idealNote(c.noteText);
      const supplierId = suppliers.byPib.get(invoice.supplierPib.value);
      const noteSupplierId = suppliers.byPib.get(note.supplierPib.value);
      if (!supplierId || !noteSupplierId) throw new Error(`case ${c.id}: supplier not in ${FILES.suppliers}`);

      const pdf = (dir: string, textFile: string) => `${dir}/${textFile.replace(/\.txt$/, '.pdf')}`;
      const invoiceDocumentId = await insertDocument(trx, scope, {
        kind: 'invoice',
        channel: 'upload',
        bytes: bytes(pdf('fakture', c.invoiceFile)),
        mediaType: 'application/pdf',
        originalName: c.invoiceFile.replace(/\.txt$/, '.pdf'),
        supplierId,
        number: invoice.invoiceNumber.value,
        receivedBy: owner,
      });
      await insertDocumentText(trx, orgId, invoiceDocumentId, 'pdf_text', c.invoiceText);

      const noteDocumentId = await insertDocument(trx, scope, {
        kind: 'delivery_note',
        channel: 'upload',
        bytes: bytes(pdf('otpremnice', c.noteFile)),
        mediaType: 'application/pdf',
        originalName: c.noteFile.replace(/\.txt$/, '.pdf'),
        supplierId: noteSupplierId,
        number: note.noteNumber.value,
        receivedBy: receiver,
      });
      await insertDocumentText(trx, orgId, noteDocumentId, 'pdf_text', c.noteText);
      documents.set(c.id, { invoice: invoiceDocumentId, note: noteDocumentId });
      if (!readings) continue;

      const invoiceExtractionId = await insertExtraction(trx, orgId, invoiceDocumentId, {
        method: 'manual',
        kind: 'invoice',
        payload: invoice,
        problems: verifyInvoice(invoice, c.invoiceText),
        createdBy: owner,
      });
      await insertExtraction(trx, orgId, noteDocumentId, { method: 'manual', kind: 'delivery_note', payload: note, problems: verifyNote(note, c.noteText), createdBy: receiver });

      // The receipt records what the note says arrived, confirmed by the receiver.
      const receiptId = await createReceipt(trx, scope, {
        locationId,
        supplierId: noteSupplierId,
        note,
        noteDocumentId,
        itemIdsBySupplierCode: catalog.itemIdsBySupplierCode,
        createdBy: receiver,
      });
      await confirmReceipt(trx, receiptId, receiver);

      // Both documents are in and paired: the case waits for its match run.
      const caseId = await createApCase(trx, scope, {
        caseRef: c.id,
        locationId,
        supplierId,
        matchType: 'three_way',
        state: 'matching',
        invoiceDocumentId,
        invoiceExtractionId,
        receiptId,
        invoiceNo: invoice.invoiceNumber.value,
        registerNo: invoice.invoiceNumber.value,
        amount: invoice.totalAmount.value,
        issueDate: invoice.issueDate.value,
        dueDate: invoice.dueDate.value,
      });
      caseIds.set(c.id, caseId);
    }
    return { orgId, companyId, locationId, ownerId: owner, receiverId: receiver, caseIds, documents };
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const db = createDb();
  const admin = createDb(adminUrl());
  seedDemo(db, admin)
    .then((t) => console.log(`seeded demo tenant ${t.orgId}: ${t.caseIds.size} AP cases (synthetic data, not financial advice)`))
    .catch((err: unknown) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => Promise.all([db.destroy(), admin.destroy()]));
}
