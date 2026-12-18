// Pieces shared by several tasks: strict JSON Schema helpers, prompt fragments
// and the message builders that wrap input data in tags.

import { parseFindings, type Finding, type Rejected } from '../../../domain/src/findings.js';
import { moneyJson } from '../../../domain/src/money.js';
import type { Parsed } from '../../../domain/src/parsing.js';

// One supplier document as text, with the file it came from.
export interface DocumentInput {
  file: string;
  text: string;
}

// Rows computed by code; a finding must cite one by id.
export interface RowsInput {
  rows: readonly { id: string }[];
}

export interface FindingsOutput {
  accepted: Finding[];
  rejected: Rejected[];
}

// Findings citing unknown rows or figures not in their row are rejected while parsing.
export const parseRowFindings = (raw: string, input: RowsInput): Parsed<FindingsOutput> =>
  parseFindings(raw, new Map(input.rows.map((r) => [r.id, r])));

// Strict-mode friendly: every property required, no additional ones, no nullables.
export const obj = (properties: Record<string, unknown>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
export const str = { type: 'string' };
export const num = { type: 'number' };
export const sourcedStr = obj({ value: str, quote: str });
export const sourcedNum = obj({ value: num, quote: str });

// Rules for the document clerks (extract_invoice, extract_note).
export const COMMON_RULES = `
- "quote" is copied character for character from the document. Values without a matching quote are rejected.
- Copy what is printed. Do not correct, calculate, or guess. Checks are done by code and other agents.
- Numbers: dot decimal in JSON (printed "1.428,00" → 1428). Dates: YYYY-MM-DD (printed "26.11.2026" → "2026-11-26").
- Return only the JSON object, no prose, no code fences.`;

// Output and rules for the analysts and the planner.
export const FINDINGS_RULES = `
RULES
- Write findings only about rows in <rows>, and put that row's "id" in "id". Unknown ids are rejected.
- Every number you write must appear in the row you cite (copy it as given). Findings with other numbers are rejected.
- Prefer flagged rows ("flagged": true / "oversold": true); skip rows with nothing notable. At most 6 findings.
- Plain, specific language for a café owner. This is decision support, not financial advice.
- Return only the JSON object, no prose, no code fences.`;

export const FINDINGS_OUTPUT = `
OUTPUT
{ "findings": [ { "id", "severity": "high" | "medium" | "low", "headline", "explanation", "action" } ] }`;

export const FINDINGS_SCHEMA = obj({
  findings: { type: 'array', items: obj({ id: str, severity: { type: 'string', enum: ['high', 'medium', 'low'] }, headline: str, explanation: str, action: str }) },
});

export const documentMessage = (file: string, text: string) => `<document file="${file}">\n${text}\n</document>`;
export const rowsMessage = (rows: readonly unknown[]) => `<rows>\n${moneyJson(rows, 1)}\n</rows>`;
export const reviewMessage = (items: readonly unknown[]) => `<items>\n${moneyJson(items, 1)}\n</items>`;
export const claimMessage = (invoiceText: string, noteText: string, failedChecks: unknown, supplier: unknown) =>
  [
    `<invoice>\n${invoiceText}\n</invoice>`,
    `<delivery_note>\n${noteText}\n</delivery_note>`,
    `<failed_checks>\n${moneyJson(failedChecks, 1)}\n</failed_checks>`,
    `<supplier>\n${JSON.stringify(supplier, null, 1)}\n</supplier>`,
  ].join('\n\n');
export const holdMessage = (invoiceNo: string, supplier: string, failedChecks: unknown) =>
  [`<invoice>\n${JSON.stringify({ invoiceNo, supplier }, null, 1)}\n</invoice>`, `<failed_checks>\n${moneyJson(failedChecks, 1)}\n</failed_checks>`].join('\n\n');
