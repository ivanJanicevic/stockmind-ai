// E02-T4: every successful agent call keeps its raw output, and what read the
// input (prompt version, model, input hash) can't change afterwards.
// - output_storage_version pins the S3 version of the raw output, as
//   document.storage_version does (storage/agentOutputs.ts);
// - a succeeded call always has its raw output stored;
// - prompt_version and model are never blank;
// - once the raw output is recorded, the row's evidence columns are frozen.
//   Rows can still be deleted: retention (OQ-32, E06-T4) will need that.
// A timestamp name, not 0011: parallel branches add migrations
// (allowUnorderedMigrations in migrate.ts).

import type { Kysely } from 'kysely';

import { asOwner } from './_sql.js';

export const up = (db: Kysely<any>) =>
  asOwner(
    db,
    `
alter table agent_call add column output_storage_version text;
alter table agent_call add constraint agent_call_output_pinned check ((output_storage_key is null) = (output_storage_version is null));
alter table agent_call add constraint agent_call_succeeded_output check (status <> 'succeeded' or output_storage_key is not null);
alter table agent_call add constraint agent_call_prompt_model_set check (btrim(prompt_version) <> '' and btrim(model) <> '');

create function agent_call_output_guard() returns trigger language plpgsql as $$
begin
  if old.output_storage_key is not null and (
    new.output_storage_key is distinct from old.output_storage_key
    or new.output_storage_version is distinct from old.output_storage_version
    or new.prompt_version is distinct from old.prompt_version
    or new.model is distinct from old.model
    or new.input_hash is distinct from old.input_hash
    or new.status is distinct from old.status
    or new.result is distinct from old.result
  ) then
    raise exception 'agent call % has its raw output recorded; its prompt, model, output and result can''t change', old.id
      using errcode = 'integrity_constraint_violation';
  end if;
  return new;
end
$$;
create trigger agent_call_output_immutable
  before update on agent_call
  for each row execute function agent_call_output_guard();
`
  );

export const down = (db: Kysely<any>) =>
  asOwner(
    db,
    `
drop trigger agent_call_output_immutable on agent_call;
drop function agent_call_output_guard();
alter table agent_call drop constraint agent_call_prompt_model_set;
alter table agent_call drop constraint agent_call_succeeded_output;
alter table agent_call drop constraint agent_call_output_pinned;
alter table agent_call drop column output_storage_version;
`
  );
