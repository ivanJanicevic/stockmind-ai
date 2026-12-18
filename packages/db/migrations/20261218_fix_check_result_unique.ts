// check_result: an invoice that repeats a line code gives two checks with the
// same name in one match run (two `price <code>` rows, say), which broke
// unique (org_id, match_run_id, name) and failed the match job. Each row now
// carries its position in the run (ordinal, from case.match), and the key is
// unique (org_id, match_run_id, name, ordinal). case.decide reads a run in
// ordinal order.
//
// Rows written before this migration get ordinal 0: the old constraint kept
// their names unique per run, so the new one holds for them. No UPDATE is
// needed (row-level security would hide the rows from one anyway). New rows
// must set ordinal; there is no default. `down` fails once a run has two
// checks with the same name.

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table check_result add column ordinal integer not null default 0 check (ordinal >= 0);
alter table check_result alter column ordinal drop default;
alter table check_result drop constraint check_result_org_id_match_run_id_name_key;
alter table check_result add constraint check_result_run_name_ordinal_key unique (org_id, match_run_id, name, ordinal);
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table check_result drop constraint check_result_run_name_ordinal_key;
alter table check_result add constraint check_result_org_id_match_run_id_name_key unique (org_id, match_run_id, name);
alter table check_result drop column ordinal;
`
  );
