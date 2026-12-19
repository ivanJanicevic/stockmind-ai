// The Kysely table types, written by hand (ADR 007, D2) so columns carry the
// domain types the pool's parsers produce (client.ts): bigint money → Minor,
// numeric → Decimal, date → 'YYYY-MM-DD' string, jsonb → the decoded value.
// jsonb is written with codec.ts toJsonb (the insert / update type is
// JsonbText<T>). Keep this in step with migrations/.

import type { ColumnType, Generated } from 'kysely';

import type { AccessSettings } from '../../domain/src/access.js';
import type { Decision, Policy } from '../../domain/src/ap.js';
import type { CheckedPriceListRow, InvoiceDoc, NoteDoc } from '../../domain/src/documents.js';
import type { Review } from '../../domain/src/findings.js';
import type { Decimal, Minor } from '../../domain/src/money.js';
import type { SourceRef } from '../../domain/src/sources.js';
import type { JsonbText } from './codec.js';

type Id = Generated<string>;
type CreatedAt = Generated<Date>;
type Defaulted<T> = Generated<T>;
type Nullable<S, I = S> = ColumnType<S | null, I | null | undefined, I | null>;

// timestamptz: an instant.
type Instant = ColumnType<Date, Date | string, Date | string>;
type InstantOrNull = Nullable<Date, Date | string>;
// date: a Belgrade business day as 'YYYY-MM-DD'.
type Day = string;
type DayOrNull = string | null;
// numeric: quantities, factors, unit prices, VAT rates.
type Numeric = ColumnType<Decimal, Decimal | string, Decimal | string>;
type NumericOrNull = Nullable<Decimal, Decimal | string>;
// bigint para.
type Money = Minor;
type MoneyOrNull = Nullable<Minor>;
// Other int8 columns (sizes, micro-units of cost).
type Int8 = ColumnType<bigint, bigint | number, bigint | number>;
type Int8OrNull = Nullable<bigint, bigint | number>;
type Json<T> = ColumnType<T, JsonbText<T>, JsonbText<T>>;
type JsonDefaulted<T> = ColumnType<T, JsonbText<T> | undefined, JsonbText<T>>;
type JsonOrNull<T> = Nullable<T, JsonbText<T>>;

// Master-data validity (see migrations/_sql.ts VALIDITY).
interface Versioned {
  valid_from: Day;
  valid_to: DayOrNull;
  version: Defaulted<number>;
}

export type OrgKind = 'agency' | 'direct';
export type BankAccountStatus = 'confirmed' | 'pending_confirmation' | 'rejected';
export type OrgRole = 'agency_admin' | 'bookkeeper';
export type CompanyRole = 'client_owner' | 'client_approver' | 'client_viewer';
export type LocationRole = 'receiver';
export type SupplierMatchType = 'three_way' | 'two_way_recurring';
export type Provenance = 'user' | 'default' | 'synthetic';
export type DocumentKind =
  | 'invoice'
  | 'corrected_invoice'
  | 'credit_note'
  | 'delivery_note'
  | 'price_list'
  | 'pos_export'
  | 'purchase_register'
  | 'cost_export'
  | 'master_data'
  | 'other';
export type DocumentChannel = 'sef' | 'upload' | 'email' | 'photo';
export type TextLayer = 'ubl' | 'pdf_text' | 'ocr';
export type ExtractionMethod = 'ubl_parser' | 'llm' | 'manual';
export type ExtractionStatus = 'pending' | 'verified' | 'failed';
export type ExtractionKind = 'invoice' | 'delivery_note';
export type ReceiptStatus = 'draft' | 'confirmed';
export type CaseMatchType = 'three_way' | 'two_way_recurring' | 'no_match_manual';
// The E10 transition table (D10).
export const AP_CASE_STATES = [
  'awaiting_receipt',
  'awaiting_invoice',
  'awaiting_pairing',
  'needs_manual_reading',
  'matching',
  'held',
  'needs_approval',
  'approved',
  'ready',
  'accepted_in_sef',
  'rejected_in_sef',
  'in_payment_batch',
  'paid',
  'closed',
] as const;
export type ApCaseState = (typeof AP_CASE_STATES)[number];
export type ClaimStatus = 'draft' | 'edited' | 'sent';
export type AgentCallStatus = 'reserved' | 'succeeded' | 'failed';
export type ActorKind = 'user' | 'system' | 'job';
export type Severity = 'high' | 'medium' | 'low';

// ── Tenancy and access ─────────────────────────────────────────────────────

export interface OrganizationTable {
  id: Id;
  name: string;
  kind: OrgKind;
  created_at: CreatedAt;
}

// The auth columns (email_verified … two_factor_enabled) are written by
// better-auth through stockmind_auth (20261219_e04t1_auth); email is lowercase.
export interface AppUserTable {
  id: Id;
  email: string;
  display_name: string;
  created_at: CreatedAt;
  disabled_at: InstantOrNull;
  email_verified: Defaulted<boolean>;
  image: Nullable<string>;
  updated_at: CreatedAt;
  two_factor_enabled: Defaulted<boolean>;
}

export interface CompanyTable {
  id: Id;
  org_id: string;
  name: string;
  pib: string;
  mb: string | null;
  address: string | null;
  vat_payer: boolean;
  approval_policy: JsonOrNull<Policy>;
  policy_version: Defaulted<number>;
  access_settings: JsonOrNull<AccessSettings>; // can() settings (domain access.ts); null = defaults
  onboarding_done: ColumnType<string[], string[] | undefined, string[]>; // completed wizard steps (20261219_e07t1)
  version: Defaulted<number>;
  created_at: CreatedAt;
}

export interface CompanyBankAccountTable extends Versioned {
  id: Id;
  org_id: string;
  company_id: string;
  account_number: string;
  bank_name: string | null;
  status: BankAccountStatus;
  is_default: Defaulted<boolean>;
  source: JsonOrNull<SourceRef>;
  verified_by: string | null;
  verified_at: InstantOrNull;
  created_at: CreatedAt;
}

export interface LocationTable {
  id: Id;
  org_id: string;
  company_id: string;
  name: string;
  address: string | null;
  day_cutoff: Defaulted<string>; // HH:MM
  version: Defaulted<number>;
  created_at: CreatedAt;
}

export interface OrgMembershipTable {
  id: Id;
  org_id: string;
  user_id: string;
  role: OrgRole;
  created_at: CreatedAt;
}

export interface CompanyAssignmentTable {
  id: Id;
  org_id: string;
  company_id: string;
  user_id: string;
  created_at: CreatedAt;
}

export interface CompanyMembershipTable {
  id: Id;
  org_id: string;
  company_id: string;
  user_id: string;
  role: CompanyRole;
  created_at: CreatedAt;
}

export interface LocationMembershipTable {
  id: Id;
  org_id: string;
  location_id: string;
  user_id: string;
  role: LocationRole;
  created_at: CreatedAt;
}

export interface InvitationTable {
  id: Id;
  org_id: string;
  email: string;
  name: string | null; // the invitee's name, for their new app_user (E04-T3)
  org_role: OrgRole | null;
  company_id: string | null;
  company_role: CompanyRole | null;
  location_id: string | null;
  location_role: LocationRole | null;
  token_hash: string;
  invited_by: string;
  expires_at: Instant;
  accepted_by: string | null;
  accepted_at: InstantOrNull;
  revoked_at: InstantOrNull;
  created_at: CreatedAt;
}

// ── Master data ────────────────────────────────────────────────────────────

export interface SupplierTable extends Versioned {
  id: Id;
  org_id: string;
  company_id: string;
  name: string;
  pib: string;
  mb: string | null;
  address: string | null;
  emails: Defaulted<string[]>;
  phone: string | null;
  match_type: Defaulted<SupplierMatchType>;
  created_at: CreatedAt;
}

export interface SupplierBankAccountTable extends Versioned {
  id: Id;
  org_id: string;
  supplier_id: string;
  account_number: string;
  bank_name: string | null;
  status: BankAccountStatus;
  source: JsonOrNull<SourceRef>;
  proposed_by: string | null; // the person who entered it; null when code saw it (E07-T2)
  verified_by: string | null; // the person who confirmed or rejected it
  verified_at: InstantOrNull;
  verification_note: string | null; // how it was confirmed out of band, or why it was rejected
  created_at: CreatedAt;
}

export interface ItemTable extends Versioned {
  id: Id;
  org_id: string;
  company_id: string;
  code: string;
  name: string;
  note_name: string | null;
  unit: string; // purchased unit
  recipe_unit: string;
  recipe_factor: Numeric; // recipe units per purchased unit
  vat_rate: NumericOrNull;
  perishable: Defaulted<boolean>;
  tracks_expiry: Defaulted<boolean>;
  created_at: CreatedAt;
}

export interface SupplierItemTable extends Versioned {
  id: Id;
  org_id: string;
  supplier_id: string;
  item_id: string;
  supplier_code: string;
  supplier_name: string;
  unit: string;
  conversion_factor: ColumnType<Decimal, Decimal | string | undefined, Decimal | string>;
  created_at: CreatedAt;
}

export type ItemMappingStatus = 'open' | 'confirmed' | 'rejected';
export type MappingConfidence = 'high' | 'medium' | 'low';

// A supplier line waiting for an item (migration 20261218_e07t4).
export interface ItemMappingProposalTable {
  id: Id;
  org_id: string;
  company_id: string;
  supplier_id: string;
  supplier_code: string | null;
  supplier_name: string;
  unit: string;
  line_text: string;
  source: Json<SourceRef>;
  candidate_supplier_item_id: string | null;
  proposed_item_id: string | null;
  confidence: MappingConfidence | null;
  quote: string | null;
  agent_call_id: string | null;
  status: Defaulted<ItemMappingStatus>;
  item_id: string | null;
  supplier_item_id: string | null;
  decided_by: string | null;
  decided_at: InstantOrNull;
  created_at: CreatedAt;
}

// A price-list reading waiting for a person (migration 20261218_e07t6).
export interface PriceListProposalTable {
  id: Id;
  org_id: string;
  company_id: string;
  supplier_id: string;
  document_id: string;
  agent_call_id: string;
  rows: Json<CheckedPriceListRow[]>;
  status: Defaulted<ItemMappingStatus>;
  price_list_id: string | null;
  decided_by: string | null;
  decided_at: InstantOrNull;
  created_at: CreatedAt;
}

export interface PriceListTable extends Versioned {
  id: Id;
  org_id: string;
  company_id: string;
  supplier_id: string;
  document_id: string | null;
  name: string;
  created_at: CreatedAt;
}

export interface PriceListLineTable extends Versioned {
  id: Id;
  org_id: string;
  price_list_id: string;
  supplier_code: string; // as on the price list and the invoice (20261218_e07t3)
  supplier_item_id: string | null; // the item mapping, when there is one (E07-T4)
  unit_price: Numeric; // excl. VAT
  vat_rate: Numeric;
  currency: Defaulted<'RSD'>;
  source: JsonOrNull<SourceRef>;
  tolerance_para: MoneyOrNull; // overrides the company's price tolerance (20261218_e07t3)
  tolerance_pct: NumericOrNull; // the same as % of unit_price; at most one of the two
  created_at: CreatedAt;
}

export interface ProductTable extends Versioned {
  id: Id;
  org_id: string;
  company_id: string;
  code: string;
  gtin: string | null;
  name: string;
  unit: Defaulted<string>;
  price: Numeric; // incl. VAT
  vat_rate: Numeric;
  tax_label: string | null;
  product_group: string;
  note_name: string | null;
  created_at: CreatedAt;
}

export interface RecipeLineTable extends Versioned {
  id: Id;
  org_id: string;
  product_id: string;
  item_id: string;
  quantity: Numeric; // in the item's recipe_unit
  created_at: CreatedAt;
}

export interface PlanningParamsTable extends Versioned {
  id: Id;
  org_id: string;
  company_id: string;
  supplier_id: string | null;
  item_id: string | null;
  lead_time_days: number | null;
  safety_stock_days: number | null;
  review_period_days: number | null;
  min_order_qty: NumericOrNull;
  provenance: Provenance;
  created_at: CreatedAt;
}

export interface RecurringExpenseTable extends Versioned {
  id: Id;
  org_id: string;
  company_id: string;
  supplier_id: string | null;
  category: string;
  description: string | null;
  expected_amount: Money;
  tolerance: Defaulted<Minor>;
  currency: Defaulted<'RSD'>;
  period: Defaulted<'monthly' | 'quarterly' | 'yearly'>;
  created_at: CreatedAt;
}

// ── Platform ───────────────────────────────────────────────────────────────

export interface AgentCallTable {
  id: Id;
  org_id: string;
  company_id: string | null;
  task: string;
  subject_type: string;
  subject_id: string;
  subject_version: number | null;
  prompt_version: string;
  provider: string;
  model: string;
  input_hash: string;
  idempotency_key: string;
  status: Defaulted<AgentCallStatus>;
  error_kind: string | null;
  attempts: Defaulted<number>;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_micros: Int8OrNull;
  latency_ms: number | null;
  output_storage_key: string | null; // raw output, storage/agentOutputs.ts
  output_storage_version: string | null;
  result: JsonOrNull<unknown>;
  reserved_at: CreatedAt;
  finished_at: InstantOrNull;
}

export interface AiBudgetTable {
  id: Id;
  org_id: string;
  month: string; // YYYY-MM
  limit_micros: Int8;
  spent_micros: ColumnType<bigint, bigint | number | undefined, bigint | number>;
  currency: Defaulted<string>;
  created_at: CreatedAt;
}

export interface SefConnectionTable {
  id: Id;
  org_id: string;
  company_id: string;
  environment: 'demo' | 'production';
  api_key_ciphertext: Buffer;
  key_id: string;
  health: Defaulted<'unknown' | 'ok' | 'failing'>;
  health_checked_at: InstantOrNull;
  last_sync_at: InstantOrNull;
  created_at: CreatedAt;
}

export interface AuditLogTable {
  id: Id;
  at: CreatedAt;
  org_id: string;
  company_id: string | null;
  actor_kind: ActorKind;
  actor_user_id: string | null;
  actor_ref: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  before: JsonOrNull<unknown>;
  after: JsonOrNull<unknown>;
  diff: JsonOrNull<unknown>;
  ip: string | null;
  user_agent: string | null;
}

export interface DomainEventTable {
  id: Id;
  org_id: string;
  company_id: string | null;
  type: string;
  entity_type: string;
  entity_id: string;
  payload: JsonDefaulted<unknown>;
  actor_user_id: string | null;
  occurred_at: CreatedAt;
}

export interface ProcessedJobTable {
  id: Id;
  org_id: string;
  job_key: string;
  job_name: string;
  job_id: string | null;
  processed_at: CreatedAt;
}

// ── Documents ──────────────────────────────────────────────────────────────

export interface DocumentTable {
  id: Id;
  org_id: string;
  company_id: string;
  kind: DocumentKind;
  channel: DocumentChannel;
  sha256: string;
  storage_key: string; // org/<org_id>/doc/<sha256>
  storage_version: string | null; // the S3 VersionId openDocument reads; null: no object stored (import, seed)
  size_bytes: Int8;
  media_type: string;
  original_name: string | null;
  supplier_id: string | null;
  number: string | null;
  sef_id: string | null;
  received_by: string | null;
  received_at: CreatedAt;
}

export interface DocumentTextTable {
  id: Id;
  org_id: string;
  document_id: string;
  layer: TextLayer;
  line_no: number;
  page: number | null;
  text: string;
  xpath: string | null;
  bbox: [number, number, number, number] | null;
}

export interface ExtractionTable {
  id: Id;
  org_id: string;
  document_id: string;
  method: ExtractionMethod;
  payload_kind: ExtractionKind;
  payload: Json<InvoiceDoc | NoteDoc>; // InvoiceDoc for 'invoice', NoteDoc for 'delivery_note'
  problems: Defaulted<string[]>;
  status: ExtractionStatus;
  agent_call_id: string | null;
  created_by: string | null;
  created_at: CreatedAt;
}

// ── Receiving ──────────────────────────────────────────────────────────────

export interface ReceiptTable {
  id: Id;
  org_id: string;
  company_id: string;
  location_id: string;
  supplier_id: string;
  delivery_note_document_id: string | null;
  delivery_note_no: string | null;
  delivery_date: Day;
  status: Defaulted<ReceiptStatus>;
  created_by: string | null;
  created_at: CreatedAt;
  confirmed_by: string | null;
  confirmed_at: InstantOrNull;
}

export interface ReceiptLineTable {
  id: Id;
  org_id: string;
  receipt_id: string;
  line_no: number;
  item_id: string | null;
  supplier_code: string;
  name: string;
  quantity: Numeric;
  unit: string;
  expiry_date: DayOrNull;
  lot: string | null;
  sources: Json<Record<string, SourceRef>>; // one per field
  created_at: CreatedAt;
}

export interface ReceiptAdjustmentTable {
  id: Id;
  org_id: string;
  receipt_id: string;
  receipt_line_id: string | null;
  change: Json<Record<string, unknown>>;
  reason: string;
  adjusted_by: string;
  adjusted_at: CreatedAt;
}

// ── Accounts payable ───────────────────────────────────────────────────────

export interface ApCaseTable {
  id: Id;
  org_id: string;
  company_id: string;
  location_id: string | null;
  supplier_id: string | null;
  case_ref: string | null;
  match_type: CaseMatchType;
  state: ApCaseState;
  version: Defaulted<number>;
  invoice_document_id: string | null;
  invoice_extraction_id: string | null;
  receipt_id: string | null;
  invoice_no: string | null;
  register_no: string | null;
  corrects_invoice_no: string | null;
  amount: MoneyOrNull;
  currency: Defaulted<'RSD'>;
  issue_date: DayOrNull;
  due_date: DayOrNull;
  sef_deadline: InstantOrNull;
  state_reason: string | null;
  created_at: CreatedAt;
  updated_at: CreatedAt;
  state_changed_at: CreatedAt;
}

// The second and later receipts of a case (E10-T2); ap_case.receipt_id is the first.
export interface ApCaseReceiptTable {
  id: Id;
  org_id: string;
  case_id: string;
  receipt_id: string;
  ordinal: number; // 2, 3, … in the order the invoice cites them
  created_at: CreatedAt;
}

export interface ApCaseRevisionTable {
  id: Id;
  org_id: string;
  case_id: string;
  version: number;
  invoice_document_id: string | null;
  invoice_extraction_id: string | null;
  invoice_no: string | null;
  decision: Decision;
  problems: Defaulted<string[]>;
  at_stake: Defaulted<Minor>;
  claim_id: string | null;
  created_at: CreatedAt;
}

export interface CheckResultTable {
  id: Id;
  org_id: string;
  case_id: string;
  case_version: number;
  match_run_id: string;
  ordinal: number; // position of the check in its match run
  name: string;
  ok: boolean;
  blocking: boolean;
  detail: string;
  impact: Defaulted<Minor>;
  sources: Json<SourceRef[]>; // never empty
  policy_version: number;
  created_at: CreatedAt;
}

export interface DecisionLogTable {
  id: Id;
  org_id: string;
  case_id: string;
  case_version: number;
  match_run_id: string | null;
  decision: Decision;
  reasons: Defaulted<string[]>;
  policy: Json<Policy>; // snapshot
  policy_version: number;
  amount: MoneyOrNull; // the amount decide() saw; null on rows from before E10-T4
  input_hash: string;
  code_version: string;
  decided_by: string | null; // null = code
  decided_at: CreatedAt;
}

export interface ClaimTable {
  id: Id;
  org_id: string;
  case_id: string;
  case_version: number;
  status: Defaulted<ClaimStatus>;
  to_email: string;
  subject: string;
  body: string;
  sources: JsonDefaulted<SourceRef[]>;
  agent_call_id: string | null;
  created_by: string | null;
  sent_by: string | null;
  sent_at: InstantOrNull;
  created_at: CreatedAt;
  updated_at: CreatedAt;
}

// E10-T5: the owner's explanation of a hold, one per case version.
export interface HoldExplanationTable {
  id: Id;
  org_id: string;
  case_id: string;
  case_version: number;
  match_run_id: string;
  text: string;
  checks: string[];
  sources: Json<SourceRef[]>; // never empty
  agent_call_id: string;
  created_at: CreatedAt;
}

export interface ApprovalTable {
  id: Id;
  org_id: string;
  case_id: string;
  case_version: number;
  decision: 'approved' | 'rejected';
  user_id: string;
  reason: string | null;
  amount: Money;
  decided_at: CreatedAt;
  // E04-T4: the needs_approval decision approved or rejected, and the request.
  decision_id: Generated<string | null>;
  input_hash: Generated<string | null>;
  ip: Generated<string | null>;
  user_agent: Generated<string | null>;
}

export interface SefActionTable {
  id: Id;
  org_id: string;
  case_id: string;
  action: 'accept' | 'reject';
  user_id: string;
  reason: string | null;
  status: Defaulted<'pending' | 'succeeded' | 'failed'>;
  request: JsonOrNull<unknown>;
  response: JsonOrNull<unknown>;
  created_at: CreatedAt;
  completed_at: InstantOrNull;
}

export interface PaymentBatchTable {
  id: Id;
  org_id: string;
  company_id: string;
  payer_account_id: string;
  status: Defaulted<'draft' | 'exported' | 'paid' | 'cancelled'>;
  bank_format: string | null;
  export_document_id: string | null;
  created_by: string;
  created_at: CreatedAt;
  exported_by: string | null;
  exported_at: InstantOrNull;
  paid_by: string | null;
  paid_at: InstantOrNull;
  paid_on: DayOrNull; // E13-T1: the date a person marked it paid
  cancelled_by: string | null;
  cancelled_at: InstantOrNull;
  cancel_reason: string | null;
}

// E11-T5: a closed month of a company (period = its first day). Reopening
// fills reopened_*; a later close is a new row.
export interface PeriodLockTable {
  id: Id;
  org_id: string;
  company_id: string;
  period: Day;
  locked_by: string;
  locked_at: CreatedAt;
  blockers: Json<Record<string, number>>; // the checklist's counts per item when it was closed
  close_reason: string | null;
  reopened_by: string | null;
  reopened_at: InstantOrNull;
  reopen_reason: string | null;
}

export interface PaymentOrderTable {
  id: Id;
  org_id: string;
  batch_id: string;
  case_id: string;
  supplier_bank_account_id: string | null;
  recipient_name: string;
  recipient_account: string;
  amount: Money;
  currency: Defaulted<'RSD'>;
  model: string | null;
  reference: string;
  payment_code: string;
  purpose: string;
  value_date: Day;
  created_at: CreatedAt;
  // E13-T1 (20261218_e13t1_payment_batches)
  case_version: number;
  case_state: 'ready' | 'approved' | 'accepted_in_sef'; // the state it was added from
  sources: Json<SourceRef[]>; // never empty
  added_by: string;
  paid_on: DayOrNull;
  paid_by: string | null;
  removed_at: InstantOrNull; // removed, dropped at export, or batch cancelled
  removed_by: string | null;
  removed_reason: string | null;
}

// ── POS, registers and analytics ───────────────────────────────────────────

export interface PosImportTable {
  id: Id;
  org_id: string;
  company_id: string;
  location_id: string;
  document_id: string;
  period_from: Day;
  period_to: Day;
  row_count: number;
  imported_by: string | null;
  imported_at: CreatedAt;
}

export interface PosReceiptLineTable {
  id: Id;
  org_id: string;
  pos_import_id: string;
  location_id: string;
  source_line: number;
  pfr_number: string;
  transaction_type: 'sale' | 'refund';
  sale_date: Day;
  sale_time: string; // HH:MM:SS
  business_day: Day;
  product_id: string | null;
  product_code: string;
  name: string;
  quantity: Numeric;
  unit_price: Numeric; // incl. VAT
  vat_rate: Numeric;
  amount: Money; // incl. VAT
  payment_method: 'card' | 'cash';
}

export interface PurchaseRegisterLineTable {
  id: Id;
  org_id: string;
  company_id: string;
  document_id: string;
  source_line: number;
  purchase_date: Day;
  supplier_id: string | null;
  supplier_name: string;
  invoice_no: string;
  note_no: string;
  supplier_code: string;
  name: string;
  unit: string;
  quantity: Numeric;
  unit_price: Numeric; // excl. VAT
  vat_rate: Numeric;
  total_incl_vat: Money;
}

export interface OperatingCostTable {
  id: Id;
  org_id: string;
  company_id: string;
  document_id: string;
  source_line: number;
  month: string; // YYYY-MM
  category: string;
  net_amount: Money; // excl. VAT
}

export interface AnalyticsSnapshotTable {
  id: Id;
  org_id: string;
  company_id: string;
  location_id: string | null;
  kind: string;
  period_from: Day;
  period_to: Day;
  rows: Json<unknown[]>;
  code_version: string;
  computed_at: CreatedAt;
}

export interface FindingTable {
  id: Id;
  org_id: string;
  company_id: string;
  snapshot_id: string | null;
  agent_call_id: string | null;
  row_id: string;
  severity: Severity;
  headline: string;
  explanation: string;
  action: string;
  sources: Json<SourceRef[]>; // never empty
  status: Defaulted<'pending' | 'accepted' | 'rejected'>;
  decided_by: string | null;
  decided_at: InstantOrNull;
  created_at: CreatedAt;
}

export interface DigestTable {
  id: Id;
  org_id: string;
  company_id: string;
  period_from: Day;
  period_to: Day;
  review: Json<Review>;
  sources: JsonDefaulted<SourceRef[]>;
  agent_call_id: string | null;
  created_at: CreatedAt;
  sent_at: InstantOrNull;
}

// ── Notifications (E12-T3) ─────────────────────────────────────────────────

export type NotificationLocale = 'sr-Latn' | 'en';
export type ApprovalEmail = 'immediate' | 'digest';

export interface NotificationPreferenceTable {
  id: Id;
  org_id: string;
  user_id: string;
  locale: Defaulted<NotificationLocale>;
  approval_email: Defaulted<ApprovalEmail>;
  digest_email: Defaulted<boolean>;
  push_enabled: Defaulted<boolean>;
  updated_at: Generated<Date>;
}

export interface PushSubscriptionTable {
  id: Id;
  org_id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  created_at: CreatedAt;
}

export interface Database {
  organization: OrganizationTable;
  app_user: AppUserTable;
  company: CompanyTable;
  company_bank_account: CompanyBankAccountTable;
  location: LocationTable;
  org_membership: OrgMembershipTable;
  company_assignment: CompanyAssignmentTable;
  company_membership: CompanyMembershipTable;
  location_membership: LocationMembershipTable;
  invitation: InvitationTable;

  supplier: SupplierTable;
  supplier_bank_account: SupplierBankAccountTable;
  item: ItemTable;
  supplier_item: SupplierItemTable;
  item_mapping_proposal: ItemMappingProposalTable;
  price_list: PriceListTable;
  price_list_line: PriceListLineTable;
  price_list_proposal: PriceListProposalTable;
  product: ProductTable;
  recipe_line: RecipeLineTable;
  planning_params: PlanningParamsTable;
  recurring_expense: RecurringExpenseTable;

  agent_call: AgentCallTable;
  ai_budget: AiBudgetTable;
  sef_connection: SefConnectionTable;
  audit_log: AuditLogTable;
  domain_event: DomainEventTable;
  processed_job: ProcessedJobTable;

  document: DocumentTable;
  document_text: DocumentTextTable;
  extraction: ExtractionTable;

  receipt: ReceiptTable;
  receipt_line: ReceiptLineTable;
  receipt_adjustment: ReceiptAdjustmentTable;

  ap_case: ApCaseTable;
  ap_case_receipt: ApCaseReceiptTable;
  ap_case_revision: ApCaseRevisionTable;
  check_result: CheckResultTable;
  decision_log: DecisionLogTable;
  claim: ClaimTable;
  hold_explanation: HoldExplanationTable;
  approval: ApprovalTable;
  sef_action: SefActionTable;
  payment_batch: PaymentBatchTable;
  payment_order: PaymentOrderTable;
  period_lock: PeriodLockTable;

  pos_import: PosImportTable;
  pos_receipt_line: PosReceiptLineTable;
  purchase_register_line: PurchaseRegisterLineTable;
  operating_cost: OperatingCostTable;
  analytics_snapshot: AnalyticsSnapshotTable;
  finding: FindingTable;
  digest: DigestTable;

  notification_preference: NotificationPreferenceTable;
  push_subscription: PushSubscriptionTable;
}
