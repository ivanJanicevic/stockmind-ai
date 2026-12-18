// Documents and provenance: one row per received file (immutable; the same
// bytes are stored once per company, 0010), its text layer, and the readings
// (extractions) of it.

import type { Kysely } from 'kysely';

import { asOwner, SHA256, tenantTable } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
-- The bytes live in object storage under org/<org_id>/doc/<sha256> (E03-T3);
-- the app role can't UPDATE or DELETE a document (0009).
-- supplier_id and number are filled only when they are known on receipt (SEF
-- XML, an import); otherwise they live in the extraction. When known, a
-- supplier can't have two documents of one kind with the same number.
create table document (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  kind text not null check (kind in (
    'invoice', 'corrected_invoice', 'credit_note', 'delivery_note', 'price_list',
    'pos_export', 'purchase_register', 'cost_export', 'master_data', 'other'
  )),
  channel text not null check (channel in ('sef', 'upload', 'email', 'photo')),
  sha256 text not null check (sha256 ~ ${SHA256}),
  storage_key text not null,
  size_bytes bigint not null check (size_bytes >= 0),
  media_type text not null,
  original_name text,
  supplier_id uuid,
  number text,
  sef_id text,
  received_by uuid references app_user (id),
  received_at timestamptz not null default now(),
  unique (org_id, id),
  check (storage_key = 'org/' || org_id::text || '/doc/' || sha256),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, supplier_id) references supplier (org_id, id)
);
create unique index document_supplier_number_uq on document (org_id, supplier_id, kind, number)
  where supplier_id is not null and number is not null;
create index document_sha256_idx on document (org_id, sha256);
${tenantTable('document')}

alter table price_list add constraint price_list_document_fkey foreign key (org_id, document_id) references document (org_id, id);

-- The text layer, one row per line (1-based): lines derived from UBL XML,
-- lines from pdfText, or OCR lines with page and bounding box. Joining a
-- layer's lines with '\\n' gives the text exactly. Immutable like document.
create table document_text (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  document_id uuid not null,
  layer text not null check (layer in ('ubl', 'pdf_text', 'ocr')),
  line_no integer not null check (line_no >= 1),
  page integer check (page >= 1),
  text text not null,
  xpath text,
  bbox double precision[] check (bbox is null or cardinality(bbox) = 4), -- [x0, y0, x1, y1], 0–1 of the page
  unique (org_id, id),
  unique (org_id, document_id, layer, line_no),
  foreign key (org_id, document_id) references document (org_id, id)
);
${tenantTable('document_text')}

-- A reading of a document: payload is an InvoiceDoc or NoteDoc (codec.ts),
-- problems are the verifyInvoice / verifyNote results.
create table extraction (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  document_id uuid not null,
  method text not null check (method in ('ubl_parser', 'llm', 'manual')),
  payload_kind text not null check (payload_kind in ('invoice', 'delivery_note')),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  problems text[] not null default '{}',
  status text not null check (status in ('pending', 'verified', 'failed')),
  agent_call_id uuid,
  created_by uuid references app_user (id),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  check (status <> 'verified' or cardinality(problems) = 0),
  check (method <> 'llm' or agent_call_id is not null),
  foreign key (org_id, document_id) references document (org_id, id),
  foreign key (org_id, agent_call_id) references agent_call (org_id, id)
);
create index extraction_document_idx on extraction (org_id, document_id, created_at);
${tenantTable('extraction')}
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop table extraction;
drop table document_text;
alter table price_list drop constraint price_list_document_fkey;
drop table document;
`
  );
