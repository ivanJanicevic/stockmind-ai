// Connection pools and the type parsers that keep domain types exact:
//   int8 (bigint money, counts) → BigInt, never a lossy number or a string;
//   numeric (quantities, prices) → the domain Decimal, never a Number;
//   date (business days)         → the 'YYYY-MM-DD' string, never a
//                                  local-midnight Date that can shift a day;
//   json / jsonb                 → revived through codec.ts.
// timestamptz stays a Date (an instant). The parsers are set per pool, not on
// the global pg.types, so other pg users in the process (pg-boss) keep theirs.

import pg from 'pg';
import type { CustomTypesConfig, PoolConfig } from 'pg';
import { Kysely, PostgresDialect } from 'kysely';

import { Decimal } from '../../domain/src/money.js';
import { parseJsonb } from './codec.js';
import type { Database } from './schema.js';

// docker-compose.yml defaults, for local dev only.
export const DEV_APP_URL = 'postgres://stockmind_app:stockmind_app@localhost:5432/stockmind';
export const DEV_ADMIN_URL = 'postgres://postgres:postgres@localhost:5432/stockmind';

// The API and worker log in as stockmind_app (row-level security applies).
export const appUrl = () => process.env.DATABASE_URL ?? DEV_APP_URL;
// Migrations, the test template and withAdmin: a login that can create roles
// and SET ROLE stockmind_owner / stockmind_support.
export const adminUrl = () => process.env.DATABASE_ADMIN_URL ?? DEV_ADMIN_URL;

const OID = { int8: 20, numeric: 1700, date: 1082, json: 114, jsonb: 3802 } as const;

const PARSERS = new Map<number, (text: string) => unknown>([
  [OID.int8, (text) => BigInt(text)],
  [OID.numeric, (text) => new Decimal(text)],
  [OID.date, (text) => text],
  [OID.json, parseJsonb],
  [OID.jsonb, parseJsonb],
]);

const builtin = pg.types.getTypeParser as unknown as (oid: number, format?: string) => unknown;

export const typeParsers: CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: string) => PARSERS.get(oid) ?? builtin(oid, format)) as unknown as CustomTypesConfig['getTypeParser'],
};

// node-postgres sends an object parameter through JSON.stringify unless it has
// toPostgres, which would send a Decimal as a quoted string. With this a
// Decimal goes out as its exact plain digits ("0.25", never "2.5e-1").
Object.defineProperty(Decimal.prototype, 'toPostgres', {
  value(this: Decimal) {
    return this.toFixed();
  },
  configurable: true,
  writable: true,
});

export const createPool = (connectionString: string, config: PoolConfig = {}) => new pg.Pool({ ...config, connectionString, types: typeParsers });

export const createDb = (connectionString: string = appUrl(), config: PoolConfig = {}) =>
  new Kysely<Database>({ dialect: new PostgresDialect({ pool: createPool(connectionString, config) }) });

export type Db = Kysely<Database>;
