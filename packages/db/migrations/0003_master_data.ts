// Master data, versioned: valid_from / valid_to say when a row applies,
// `version` counts its edits (a database SourceRef cites table, id and
// version). Quantities, factors and prices are unconstrained numeric (never
// numeric(p,s), which rounds silently); money is bigint para.

import type { Kysely } from 'kysely';

import { asOwner, tenantTable, VALIDITY } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
-- No PIB or MB checksum constraint (PIB is a verify item, MB is OQ-23).
create table supplier (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  name text not null check (btrim(name) <> ''),
  pib text not null,
  mb text,
  address text,
  emails text[] not null default '{}',
  phone text,
  -- three_way: invoice + receipt + agreed prices; two_way_recurring: rent,
  -- utilities and the like, checked against recurring_expense (E10).
  match_type text not null default 'three_way' check (match_type in ('three_way', 'two_way_recurring')),
  ${VALIDITY},
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, company_id, pib),
  foreign key (org_id, company_id) references company (org_id, id)
);
${tenantTable('supplier')}

-- pending_confirmation holds every invoice that names the account (E07, E10).
create table supplier_bank_account (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  supplier_id uuid not null,
  account_number text not null,
  bank_name text,
  status text not null check (status in ('confirmed', 'pending_confirmation', 'rejected')),
  source jsonb, -- SourceRef: where the account came from
  verified_by uuid references app_user (id),
  verified_at timestamptz,
  ${VALIDITY},
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, supplier_id, account_number),
  foreign key (org_id, supplier_id) references supplier (org_id, id)
);
${tenantTable('supplier_bank_account')}

-- Internal goods and materials. unit = the purchased unit (as on delivery
-- notes); recipe_unit and recipe_factor (recipe units per purchased unit)
-- convert recipe consumption, e.g. 1 kom of beans = 1000 g.
create table item (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  code text not null check (btrim(code) <> ''),
  name text not null,
  note_name text,
  unit text not null,
  recipe_unit text not null,
  recipe_factor numeric not null check (recipe_factor > 0),
  vat_rate numeric,
  perishable boolean not null default false,
  tracks_expiry boolean not null default false,
  ${VALIDITY},
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, company_id, code),
  foreign key (org_id, company_id) references company (org_id, id)
);
${tenantTable('item')}

-- A supplier's code and name for one of our items. conversion_factor = item
-- units per supplier unit.
create table supplier_item (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  supplier_id uuid not null,
  item_id uuid not null,
  supplier_code text not null check (btrim(supplier_code) <> ''),
  supplier_name text not null,
  unit text not null,
  conversion_factor numeric not null default 1 check (conversion_factor > 0),
  ${VALIDITY},
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, supplier_id, supplier_code),
  foreign key (org_id, supplier_id) references supplier (org_id, id),
  foreign key (org_id, item_id) references item (org_id, id)
);
${tenantTable('supplier_item')}

-- Agreed prices. document_id (the price list as received) gets its foreign
-- key in 0005_documents.
create table price_list (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  supplier_id uuid not null,
  document_id uuid,
  name text not null,
  ${VALIDITY},
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, supplier_id) references supplier (org_id, id)
);
${tenantTable('price_list')}

create table price_list_line (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  price_list_id uuid not null,
  supplier_item_id uuid not null,
  unit_price numeric not null check (unit_price >= 0), -- excl. VAT, per supplier unit
  vat_rate numeric not null check (vat_rate >= 0),
  currency text not null default 'RSD' check (currency in ('RSD')),
  source jsonb, -- SourceRef into the price list
  ${VALIDITY},
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, price_list_id, supplier_item_id, valid_from),
  foreign key (org_id, price_list_id) references price_list (org_id, id),
  foreign key (org_id, supplier_item_id) references supplier_item (org_id, id)
);
${tenantTable('price_list_line')}

-- POS articles. price incl. VAT.
create table product (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  code text not null check (btrim(code) <> ''),
  gtin text,
  name text not null,
  unit text not null default 'kom',
  price numeric not null check (price >= 0),
  vat_rate numeric not null check (vat_rate >= 0),
  tax_label text,
  product_group text not null,
  note_name text, -- the delivery-note item a bottled product is sold from
  ${VALIDITY},
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, company_id, code),
  foreign key (org_id, company_id) references company (org_id, id)
);
${tenantTable('product')}

-- A recipe (normativ): item quantity, in the item's recipe_unit, per product sold.
create table recipe_line (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  product_id uuid not null,
  item_id uuid not null,
  quantity numeric not null check (quantity > 0),
  ${VALIDITY},
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique (org_id, product_id, item_id, valid_from),
  foreign key (org_id, product_id) references product (org_id, id),
  foreign key (org_id, item_id) references item (org_id, id)
);
${tenantTable('recipe_line')}

-- Planning parameters. A row with no supplier and no item holds the company
-- defaults; supplier_id / item_id narrow it. Every row says where its values
-- come from: a person, a product default, or synthetic demo data.
create table planning_params (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  supplier_id uuid,
  item_id uuid,
  lead_time_days integer check (lead_time_days >= 0),
  safety_stock_days integer check (safety_stock_days >= 0),
  review_period_days integer check (review_period_days > 0),
  min_order_qty numeric check (min_order_qty > 0),
  provenance text not null check (provenance in ('user', 'default', 'synthetic')),
  ${VALIDITY},
  created_at timestamptz not null default now(),
  unique (org_id, id),
  unique nulls not distinct (org_id, company_id, supplier_id, item_id, valid_from),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, supplier_id) references supplier (org_id, id),
  foreign key (org_id, item_id) references item (org_id, id)
);
${tenantTable('planning_params')}

-- Rent, utilities, telecom: invoices with no delivery, checked against the
-- expected amount and tolerance (para).
create table recurring_expense (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  company_id uuid not null,
  supplier_id uuid,
  category text not null,
  description text,
  expected_amount bigint not null check (expected_amount >= 0),
  tolerance bigint not null default 0 check (tolerance >= 0),
  currency text not null default 'RSD' check (currency in ('RSD')),
  period text not null default 'monthly' check (period in ('monthly', 'quarterly', 'yearly')),
  ${VALIDITY},
  created_at timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, company_id) references company (org_id, id),
  foreign key (org_id, supplier_id) references supplier (org_id, id)
);
${tenantTable('recurring_expense')}
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop table recurring_expense;
drop table planning_params;
drop table recipe_line;
drop table product;
drop table price_list_line;
drop table price_list;
drop table supplier_item;
drop table item;
drop table supplier_bank_account;
drop table supplier;
`
  );
