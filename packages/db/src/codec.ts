// jsonb ↔ domain values. JSON has no bigint and no decimal, so money (Minor,
// a bigint) and Decimals are written as tagged objects and revived on read:
//   9240,00 RSD   → {"$minor":"924000"}
//   0,25 (qty)    → {"$decimal":"0.25"}
// Everything else is plain JSON. Every jsonb write goes through toJsonb
// (JSON.stringify throws on a bigint, and would turn a Decimal into a bare
// string); every jsonb read is revived by the pool's type parser (client.ts).
//
// SourceRefs are plain JSON, but the database can't check them (a documentId
// inside jsonb can dangle), so readers validate them with sourceRef /
// sourceRefs and resolve documentIds only through tenant-scoped lookups.

import { Decimal, minor } from '../../domain/src/money.js';
import { isSourceRef, type SourceRef } from '../../domain/src/sources.js';

declare const jsonb: unique symbol;
// JSON text made by toJsonb, typed with the value it holds. Postgres casts the
// text parameter to the jsonb column it goes into.
export type JsonbText<T> = string & { readonly [jsonb]: T };

export function toJsonb<T>(value: T): JsonbText<T> {
  const text = JSON.stringify(value, function (this: Record<string, unknown>, key: string, v: unknown) {
    const raw = this[key]; // before toJSON: a Decimal's toJSON already made it a string
    if (typeof raw === 'bigint') return { $minor: raw.toString() };
    if (Decimal.isDecimal(raw)) return { $decimal: raw.toFixed() };
    return v;
  });
  if (text === undefined) throw new Error('value has no JSON form');
  return text as JsonbText<T>;
}

const tagged = <K extends string>(value: unknown, tag: K): value is Record<K, string> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === 1 &&
  typeof (value as Record<string, unknown>)[tag] === 'string';

// JSON.parse reviver for the tagged forms.
export function reviveJsonb(_key: string, value: unknown): unknown {
  if (tagged(value, '$minor')) return minor(BigInt(value.$minor));
  if (tagged(value, '$decimal')) return new Decimal(value.$decimal);
  return value;
}

export const parseJsonb = (text: string): unknown => JSON.parse(text, reviveJsonb);

// A SourceRef read back from jsonb, checked.
export function sourceRef(value: unknown, where = 'source'): SourceRef {
  if (!isSourceRef(value)) throw new Error(`${where} is not a SourceRef`);
  return value;
}

export function sourceRefs(value: unknown, where = 'sources'): SourceRef[] {
  if (!Array.isArray(value)) throw new Error(`${where} is not an array of SourceRefs`);
  return value.map((v, i) => sourceRef(v, `${where}[${i}]`));
}
