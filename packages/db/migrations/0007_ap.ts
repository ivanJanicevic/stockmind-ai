// Accounts payable: the case (invoice + receipt), its earlier invoice
// versions, check results and decisions, claims, approvals, SEF actions and
// payments. Amounts are bigint para.

import type { Kysely } from 'kysely';

import { asOwner, SHA256, tenantTable } from './_sql.js';

const DECISIONS = `('ready', 'approved', 'needs_approval', 'held')`;

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
-- States: the E10 transition table (D10). Transitions are a pure function in
-- the domain (E03-T4); updates compare-and-set on (state, version).
-- version: 1, then +1 for every corrected invoice / credit note; register_no
-- keys the agreed lines (the original's number for a corrected invoice).
create table ap_case (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  location_id uuid,
  supplier_id uuid,
  case_ref text, -- a short label, e.g. "04"
  match_type text not null check (match_type in ('three_way', 'two_way_recurring', 'no_match_manual')),
  state text not null check (state in (
    'awaiting_receipt', 'awaiting_invoice', 'awaiting_pairing', 'needs_manual_reading', 'matching',
    'held', 'needs_approval', 'approved', 'ready', 'accepted_in_sef', 'rejected_in_sef',
    'in_payment_batch', 'paid', 'closed'
  )),
  version integer not null default 1 check (version >= 1),
  invoice_document_id uuid,
  invoice_extraction_id uuid,
  receipt_id uuid,
  invoice_no text,
  register_no text,
  corrects_invoice_no text,
  amount bigint, -- amount to pay, para
  currency text not null default 'RSD' check (currency in ('RSD')),
  issue_date date,
  due_date date,
  sef_deadline timestamptz,
  state_reason text, -- e.g. why an approver rejected, why it was closed
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  state_changed_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, location_id) references location (org_id, id),
  foreign key (org_id, supplier_id) references supplier (org_id, id),
  foreign key (org_id, invoice_document_id) references document (org_id, id),
  foreign key (org_id, invoice_extraction_id) references extraction (org_id, id),
  foreign key (org_id, receipt_id) references receipt (org_id, id)
);
create index ap_case_state_idx on ap_case (org_id, company_id, state);
${tenantTable('ap_case')}

-- One row per check per match run. sources must not be empty: every number
-- has a source.
create table check_result (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  case_id uuid not null,
  case_version integer not null,
  match_run_id uuid not null,
  name text not null,
  ok boolean not null,
  blocking boolean not null,
  detail text not null,
  impact bigint not null default 0, -- amount at stake incl. VAT, para
  sources jsonb not null check (jsonb_typeof(sources) = 'array' and jsonb_array_length(sources) > 0),
  policy_version integer not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, match_run_id, name),
  foreign key (org_id, case_id) references ap_case (org_id, id)
);
create index check_result_case_idx on check_result (org_id, case_id, case_version);
${tenantTable('check_result')}

-- Every decision, replayable: the policy as it was (snapshot), the hash of
-- the inputs and the code version. decided_by is null when code decided.
create table decision_log (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  case_id uuid not null,
  case_version integer not null,
  match_run_id uuid,
  decision text not null check (decision in ${DECISIONS}),
  reasons text[] not null default '{}',
  policy jsonb not null check (jsonb_typeof(policy) = 'object'),
  policy_version integer not null,
  input_hash text not null check (input_hash ~ ${SHA256}),
  code_version text not null check (btrim(code_version) <> ''),
  decided_by uuid references app_user (id),
  decided_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, case_id) references ap_case (org_id, id)
);
${tenantTable('decision_log')}

create table claim (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  case_id uuid not null,
  case_version integer not null,
  status text not null default 'draft' check (status in ('draft', 'edited', 'sent')),
  to_email text not null,
  subject text not null,
  body text not null,
  sources jsonb not null default '[]' check (jsonb_typeof(sources) = 'array'),
  agent_call_id uuid,
  created_by uuid references app_user (id),
  sent_by uuid references app_user (id),
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id),
  check (status <> 'sent' or (sent_by is not null and sent_at is not null)),
  foreign key (org_id, case_id) references ap_case (org_id, id),
  foreign key (org_id, agent_call_id) references agent_call (org_id, id)
);
${tenantTable('claim')}

-- Earlier invoice versions of a case (the prototype's Revision / history).
create table ap_case_revision (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  case_id uuid not null,
  version integer not null check (version >= 1),
  invoice_document_id uuid,
  invoice_extraction_id uuid,
  invoice_no text,
  decision text not null check (decision in ${DECISIONS}),
  problems text[] not null default '{}',
  at_stake bigint not null default 0,
  claim_id uuid,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, case_id, version),
  foreign key (org_id, case_id) references ap_case (org_id, id),
  foreign key (org_id, invoice_document_id) references document (org_id, id),
  foreign key (org_id, invoice_extraction_id) references extraction (org_id, id),
  foreign key (org_id, claim_id) references claim (org_id, id)
);
${tenantTable('ap_case_revision')}

-- Append-only (0009): a person's approval or rejection of one case version.
create table approval (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  case_id uuid not null,
  case_version integer not null,
  decision text not null check (decision in ('approved', 'rejected')),
  user_id uuid not null references app_user (id),
  reason text,
  amount bigint not null, -- the amount approved, para
  decided_at timestamptz not null default now(),
  unique (org_id, id),
  check (decision <> 'rejected' or btrim(coalesce(reason, '')) <> ''),
  foreign key (org_id, case_id) references ap_case (org_id, id)
);
${tenantTable('approval')}

-- Accept or reject in SEF: always a person, a reject always has a reason.
create table sef_action (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  case_id uuid not null,
  action text not null check (action in ('accept', 'reject')),
  user_id uuid not null references app_user (id),
  reason text,
  status text not null default 'pending' check (status in ('pending', 'succeeded', 'failed')),
  request jsonb,
  response jsonb,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (org_id, id),
  check (action <> 'reject' or btrim(coalesce(reason, '')) <> ''),
  foreign key (org_id, case_id) references ap_case (org_id, id)
);
${tenantTable('sef_action')}

create table payment_batch (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  payer_account_id uuid not null,
  status text not null default 'draft' check (status in ('draft', 'exported', 'paid', 'cancelled')),
  bank_format text,
  export_document_id uuid, -- the exported file
  created_by uuid not null references app_user (id),
  created_at timestamptz not null default now(),
  exported_by uuid references app_user (id),
  exported_at timestamptz,
  paid_by uuid references app_user (id),
  paid_at timestamptz,
  unique (org_id, id),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, payer_account_id) references company_bank_account (org_id, id),
  foreign key (org_id, export_document_id) references document (org_id, id)
);
${tenantTable('payment_batch')}

-- model + reference = poziv na broj; payment_code = šifra plaćanja.
create table payment_order (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  batch_id uuid not null,
  case_id uuid not null,
  supplier_bank_account_id uuid,
  recipient_name text not null,
  recipient_account text not null,
  amount bigint not null check (amount > 0),
  currency text not null default 'RSD' check (currency in ('RSD')),
  model text,
  reference text not null,
  payment_code text not null,
  purpose text not null,
  value_date date not null,
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, batch_id, case_id),
  foreign key (org_id, batch_id) references payment_batch (org_id, id),
  foreign key (org_id, case_id) references ap_case (org_id, id),
  foreign key (org_id, supplier_bank_account_id) references supplier_bank_account (org_id, id)
);
${tenantTable('payment_order')}
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop table payment_order;
drop table payment_batch;
drop table sef_action;
drop table approval;
drop table ap_case_revision;
drop table claim;
drop table decision_log;
drop table check_result;
drop table ap_case;
`
  );
