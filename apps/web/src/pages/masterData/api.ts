// The master-data API (apps/api/src/routes/masterData.ts). Money-like values
// (prices, factors, VAT rates on items) arrive as decimal strings; dates as
// "YYYY-MM-DD"; timestamps as ISO strings.

import { api } from '../../session/api';

export type SourceRef = {
  documentId?: string;
  locator:
    | { kind: 'ubl'; xpath: string }
    | { kind: 'line'; n: number }
    | { kind: 'ocr'; page: number; line: number; bbox: [number, number, number, number] }
    | { kind: 'row'; table: string; id: string; version?: number }
    | { kind: 'user'; userId: string; at: string };
  quote?: string;
};

export type DocumentRef = { id: string; name: string; kind: string };

export type Permissions = { userId: string; supplierEdit: boolean; priceListEdit: boolean; bankAccountConfirm: boolean };

export type MatchType = 'three_way' | 'two_way_recurring';

export type Supplier = {
  id: string;
  name: string;
  pib: string;
  mb: string | null;
  address: string | null;
  emails: string[];
  phone: string | null;
  match_type: MatchType;
  valid_from: string;
  valid_to: string | null;
  version: number;
};

export type AccountStatus = 'pending_confirmation' | 'confirmed' | 'rejected';

export type SupplierAccount = {
  id: string;
  supplierId: string;
  supplierName: string;
  supplierPib: string;
  accountNumber: string;
  bankName: string | null;
  status: AccountStatus;
  source: SourceRef | null;
  document: DocumentRef | null;
  proposedBy: string | null;
  proposedByName: string | null;
  verifiedBy: string | null;
  verifiedByName: string | null;
  verifiedAt: string | null;
  note: string | null;
  validFrom: string;
  createdAt: string;
};

export type PriceList = {
  id: string;
  supplierId: string;
  supplierName: string;
  name: string;
  validFrom: string;
  validTo: string | null;
  version: number;
  document: DocumentRef | null;
};

export type PriceLine = {
  id: string;
  supplierCode: string;
  price: string;
  vatRate: number;
  validFrom: string;
  validTo: string | null;
  tolerance: { para: string } | { pct: number } | null;
  source: SourceRef | null;
  document: DocumentRef | null;
};

type Sourced<T> = { value: T; quote: string };

export type ProposalRow = {
  code: Sourced<string>;
  name: Sourced<string>;
  unit: Sourced<string>;
  price: Sourced<string>;
  vatRate: Sourced<number>;
  validFrom: Sourced<string>;
  line: number;
  problems: string[];
};

export type PriceListProposal = {
  id: string;
  supplierId: string;
  supplierName: string;
  document: DocumentRef;
  createdAt: string;
  rows: ProposalRow[];
};

export type CsvColumns = { supplierCode: string; unitPrice: string; vatRate: string };
export type CsvPreview = { header: string[]; lines: { supplierCode: string; unitPrice: string; vatRate: number; line: number; quote: string }[] | null };

export type Item = {
  id: string;
  code: string;
  name: string;
  note_name: string | null;
  unit: string;
  recipe_unit: string;
  recipe_factor: string;
  vat_rate: string | null;
  perishable: boolean;
  tracks_expiry: boolean;
};

export type SupplierItem = {
  id: string;
  supplier_id: string;
  supplierName: string;
  item_id: string;
  supplier_code: string;
  supplier_name: string;
  unit: string;
  conversion_factor: string;
};

export type ItemProposal = {
  id: string;
  supplierId: string;
  supplierName: string | null;
  supplierCode: string | null;
  name: string;
  unit: string;
  lineText: string;
  source: SourceRef;
  document: DocumentRef | null;
  candidateSupplierItemId: string | null;
  proposedItemId: string | null;
  confidence: 'high' | 'medium' | 'low' | null;
  quote: string | null;
  byAgent: boolean;
  createdAt: string;
};

const base = (companyId: string) => `/api/companies/${encodeURIComponent(companyId)}`;

const send = <T>(path: string, method: 'POST' | 'PATCH', body: unknown) =>
  api<T>(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const fetchPermissions = (co: string) => api<Permissions>(`${base(co)}/master-data/permissions`);

export const fetchSuppliers = async (co: string) => (await api<{ suppliers: Supplier[] }>(`${base(co)}/suppliers`)).suppliers;
export type SupplierInput = { name: string; pib?: string; mb: string | null; address: string | null; emails: string[]; phone: string | null; matchType: MatchType; validFrom?: string };
export const createSupplier = (co: string, s: SupplierInput) => send<{ supplier: Supplier }>(`${base(co)}/suppliers`, 'POST', s);
export const updateSupplier = (co: string, id: string, s: SupplierInput) => send<{ supplier: Supplier }>(`${base(co)}/suppliers/${id}`, 'PATCH', s);

export const fetchAccounts = async (co: string) => (await api<{ accounts: SupplierAccount[] }>(`${base(co)}/supplier-accounts`)).accounts;
export const confirmAccount = (co: string, id: string, note: string) => send<{ matchJobIds: string[] }>(`${base(co)}/supplier-accounts/${id}/confirm`, 'POST', { note });
export const rejectAccount = (co: string, id: string, reason: string) => send<unknown>(`${base(co)}/supplier-accounts/${id}/reject`, 'POST', { reason });

export const fetchPriceLists = async (co: string) => (await api<{ priceLists: PriceList[] }>(`${base(co)}/price-lists`)).priceLists;
export const fetchPriceLines = (co: string, supplierId: string, date: string) =>
  api<{ hasPriceList: boolean; lines: PriceLine[] }>(`${base(co)}/price-lists/lines?supplierId=${encodeURIComponent(supplierId)}&date=${encodeURIComponent(date)}`);
export const changePrice = (co: string, c: { supplierId: string; supplierCode: string; unitPrice: string; vatRate: string; validFrom: string }) =>
  send<{ lineId: string }>(`${base(co)}/price-lists/changes`, 'POST', c);

function csvForm(file: File, delimiter: string, fields: Record<string, string>): FormData {
  const form = new FormData();
  form.set('file', file);
  form.set('delimiter', delimiter);
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return form;
}
export const previewCsv = (co: string, file: File, delimiter: string, columns: CsvColumns | null) =>
  api<CsvPreview>(`${base(co)}/price-lists/csv/preview`, { method: 'POST', body: csvForm(file, delimiter, columns ? { columns: JSON.stringify(columns) } : {}) });
export const importCsv = (co: string, file: File, delimiter: string, columns: CsvColumns, list: { supplierId: string; name: string; validFrom: string; validTo: string }) =>
  api<{ priceListId: string; lines: number }>(`${base(co)}/price-lists/csv`, {
    method: 'POST',
    body: csvForm(file, delimiter, { columns: JSON.stringify(columns), ...list }),
  });

export const fetchPriceListProposals = async (co: string) => (await api<{ proposals: PriceListProposal[] }>(`${base(co)}/price-list-proposals`)).proposals;
export const confirmPriceListProposal = (co: string, id: string, c: { name: string; validFrom: string; validTo?: string; rows: number[] }) =>
  send<{ priceListId: string }>(`${base(co)}/price-list-proposals/${id}/confirm`, 'POST', c);
export const rejectPriceListProposal = (co: string, id: string) => send<unknown>(`${base(co)}/price-list-proposals/${id}/reject`, 'POST', {});

export const fetchItems = async (co: string) => (await api<{ items: Item[] }>(`${base(co)}/items`)).items;
export type ItemInput = { name: string; unit: string; recipeUnit: string; recipeFactor: string; perishable: boolean; tracksExpiry: boolean };
export const updateItem = (co: string, id: string, it: ItemInput) => send<{ item: Item }>(`${base(co)}/items/${id}`, 'PATCH', it);
export const fetchSupplierItems = async (co: string) => (await api<{ supplierItems: SupplierItem[] }>(`${base(co)}/supplier-items`)).supplierItems;
export const updateSupplierItem = (co: string, id: string, si: { itemId: string; name: string; unit: string; factor: string }) =>
  send<{ supplierItem: SupplierItem }>(`${base(co)}/supplier-items/${id}`, 'PATCH', si);
export const fetchItemProposals = async (co: string) => (await api<{ proposals: ItemProposal[] }>(`${base(co)}/item-proposals`)).proposals;
export const confirmItemProposals = (co: string, decisions: { proposalId: string; itemId: string; factor: string; validFrom: string }[]) =>
  send<unknown>(`${base(co)}/item-proposals/confirm`, 'POST', { decisions });
export const rejectItemProposals = (co: string, ids: string[]) => send<unknown>(`${base(co)}/item-proposals/reject`, 'POST', { ids });

// Today in Belgrade, as "YYYY-MM-DD".
export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Belgrade' }).format(new Date());
