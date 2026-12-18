// Receiving: the receipt (prijemnica) is OUR record of what arrived at a
// location. Immutable after confirmation (triggers in 0009); it changes only
// through a receipt_adjustment by a different user, with a reason.

import type { Kysely } from 'kysely';

import { asOwner, tenantTable } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
create table receipt (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  location_id uuid not null,
  supplier_id uuid not null,
  delivery_note_document_id uuid,
  delivery_note_no text,
  delivery_date date not null,
  status text not null default 'draft' check (status in ('draft', 'confirmed')),
  created_by uuid references app_user (id),
  created_at timestamptz not null default now(),
  confirmed_by uuid references app_user (id),
  confirmed_at timestamptz,
  unique (org_id, id),
  check (
    (status = 'draft' and confirmed_by is null and confirmed_at is null)
    or (status = 'confirmed' and confirmed_by is not null and confirmed_at is not null)
  ),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, location_id) references location (org_id, id),
  foreign key (org_id, supplier_id) references supplier (org_id, id),
  foreign key (org_id, delivery_note_document_id) references document (org_id, id)
);
${tenantTable('receipt')}

-- sources: one SourceRef per field ({ "quantity": ref, "expiryDate": ref, … }),
-- from OCR / the note's text layer or a user's entry. Expiry and lot come only
-- from here (planning: a lot's expiry comes from a confirmed receipt).
create table receipt_line (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  receipt_id uuid not null,
  line_no integer not null check (line_no >= 1),
  item_id uuid,
  supplier_code text not null,
  name text not null,
  quantity numeric not null check (quantity >= 0),
  unit text not null,
  expiry_date date,
  lot text,
  sources jsonb not null check (jsonb_typeof(sources) = 'object'),
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, receipt_id, line_no),
  foreign key (org_id, receipt_id) references receipt (org_id, id),
  foreign key (org_id, item_id) references item (org_id, id)
);
${tenantTable('receipt_line')}

-- A change to a confirmed receipt: what changed (jsonb through codec.ts), why,
-- by whom. The case shows "adjusted after invoice".
create table receipt_adjustment (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  receipt_id uuid not null,
  receipt_line_id uuid,
  change jsonb not null check (jsonb_typeof(change) = 'object'),
  reason text not null check (btrim(reason) <> ''),
  adjusted_by uuid not null references app_user (id),
  adjusted_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, receipt_id) references receipt (org_id, id),
  foreign key (org_id, receipt_line_id) references receipt_line (org_id, id)
);
${tenantTable('receipt_adjustment')}
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop table receipt_adjustment;
drop table receipt_line;
drop table receipt;
`
  );
