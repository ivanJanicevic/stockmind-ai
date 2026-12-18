// The audit log and the domain-event history (E03-T6). Both are written in
// the same transaction as the change they describe, so they commit or roll
// back with it, and both are append-only: the app role has no UPDATE or
// DELETE on them (migrations/0009). The organization comes from the
// transaction's tenant (withTenant), so a row can't land in another org.
//
// domain_event is history only (D6): pg-boss is the only outbox and nothing
// relays these rows. No partitioning and no retention yet (OQ-32).

import { sql } from 'kysely';

import { toJsonb } from './codec.js';
import type { Tx } from './tx.js';

const CURRENT_ORG = sql<string>`nullif(current_setting('app.org_id', true), '')::uuid`;

type Fields = Record<string, unknown>;

// A human (ip and user agent come from the request) or a job.
export type Actor = { userId: string } | { system: string };

export interface AuditEntry {
  actor: Actor;
  action: string; // e.g. 'case.approve'
  entity: string; // entity type, e.g. 'ap_case'
  id: string; // entity id
  before: Fields | null; // null when the entity is created
  after: Fields | null; // null when the entity is removed
  ip?: string;
  ua?: string;
}

// The top-level keys whose value changed, with the old and new value. Values
// are compared in their jsonb form, so bigint money and Decimals compare by
// value. A key missing on one side has no `before` or `after`.
export function diff(before: Fields | null, after: Fields | null): Record<string, { before?: unknown; after?: unknown }> {
  const b = before ?? {};
  const a = after ?? {};
  const changed: Record<string, { before?: unknown; after?: unknown }> = {};
  for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
    const old = b[key];
    const now = a[key];
    const same = old === undefined || now === undefined ? old === now : toJsonb(old) === toJsonb(now);
    if (!same) changed[key] = { before: old, after: now };
  }
  return changed;
}

export async function audit(trx: Tx, entry: AuditEntry): Promise<void> {
  await trx
    .insertInto('audit_log')
    .values({
      org_id: CURRENT_ORG,
      actor_kind: 'userId' in entry.actor ? 'user' : 'job',
      actor_user_id: 'userId' in entry.actor ? entry.actor.userId : null,
      actor_ref: 'system' in entry.actor ? entry.actor.system : null,
      action: entry.action,
      entity_type: entry.entity,
      entity_id: entry.id,
      before: entry.before === null ? null : toJsonb(entry.before),
      after: entry.after === null ? null : toJsonb(entry.after),
      diff: toJsonb(diff(entry.before, entry.after)),
      ip: entry.ip ?? null,
      user_agent: entry.ua ?? null,
    })
    .execute();
}

// The entity an event is about.
export interface Subject {
  entity: string; // entity type, e.g. 'ap_case'
  id: string;
}

// type: e.g. 'document.received', 'receipt.confirmed', 'case.decided'.
export async function recordEvent(trx: Tx, type: string, subject: Subject, payload: Fields): Promise<void> {
  await trx
    .insertInto('domain_event')
    .values({ org_id: CURRENT_ORG, type, entity_type: subject.entity, entity_id: subject.id, payload: toJsonb(payload) })
    .execute();
}

// Reads for the case timeline (E11-T3), oldest first.
export const auditTrail = (trx: Tx, subject: Subject) =>
  trx
    .selectFrom('audit_log')
    .selectAll()
    .where('entity_type', '=', subject.entity)
    .where('entity_id', '=', subject.id)
    .orderBy('at')
    .orderBy('id')
    .execute();

export const eventHistory = (trx: Tx, subject: Subject) =>
  trx
    .selectFrom('domain_event')
    .selectAll()
    .where('entity_type', '=', subject.entity)
    .where('entity_id', '=', subject.id)
    .orderBy('occurred_at')
    .orderBy('id')
    .execute();

// Every human action endpoint of apps/api, so a test can check that each one
// writes an audit row. Starts empty; E04 and E11 add their endpoints here.
export interface ActionEndpoint {
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string; // e.g. '/cases/:id/approve'
  action: string; // the audit action it writes
}

export const actionEndpoints: ActionEndpoint[] = [];
