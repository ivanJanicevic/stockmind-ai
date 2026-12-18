// Hold explainer (E10-T5): one to three plain sentences for the café owner on
// why an invoice is on hold, citing the failed checks by name. It explains
// only: code decided the hold (decide()), and a bookkeeper resolves it. Text
// with a figure that is not in the input, or citing a check that did not
// fail, is rejected; the case then shows the plain list of failed checks.

import { allowedFigures } from '../../../domain/src/findings.js';
import type { Minor } from '../../../domain/src/money.js';
import { extractJson, isObject, isString, unsourcedFigures, type Parsed } from '../../../domain/src/parsing.js';
import type { AgentTask } from '../runtime.js';
import { holdMessage, obj, str } from './shared.js';

export interface HoldCheck {
  name: string; // check_result.name, e.g. "price OPT-CC-025"
  detail: string;
  impactRsd: Minor; // amount at stake, incl. VAT (0 if none)
}

export interface ExplainHoldInput {
  invoiceNo: string;
  supplier: string; // the supplier's name, as on file ('' when unknown)
  failedChecks: readonly HoldCheck[]; // the blocking checks that failed in the decided match run
}

export interface HoldExplanation {
  text: string;
  checks: string[]; // names of the failed checks the text explains
}

export const MAX_EXPLANATION_CHARS = 600;

export const HOLD_EXPLAINER = `
You explain to the owner of a small Serbian café why one supplier invoice is on hold and will not be paid yet.

INPUT
- <invoice>: the invoice number and the supplier.
- <failed_checks>: the checks that failed, each with "name", "detail" and "impactRsd" (the amount at stake, 0 if none).

TASK
Write 1 to 3 short sentences in plain Serbian (Latin script) for someone who is not a bookkeeper: what does not match and what it means for paying the invoice.

OUTPUT
{ "text": string, "checks": [the "name" of every check the text explains] }

RULES
- Explain only the checks in <failed_checks>; cite each one you mention by its exact "name" in "checks". Unknown names are rejected.
- Use only figures that appear in the input, copied as given. Text with any other figure is rejected.
- No accounting terms, no blame, no advice on whether to pay: code put the invoice on hold and the bookkeeper resolves it.
- At most ${MAX_EXPLANATION_CHARS} characters. Return only the JSON object, no prose, no code fences.`;

export const EXPLAIN_HOLD_SCHEMA = obj({ text: str, checks: { type: 'array', items: str } });

// Shape only; the cited checks and figures are checked by verifyExplanation.
export function parseExplanation(raw: string): Parsed<HoldExplanation> {
  try {
    const json = extractJson(raw);
    if (!isObject(json) || !isString(json.text) || !Array.isArray(json.checks) || !json.checks.every(isString)) {
      throw new Error('answer must be { text, checks: [names] } with a non-empty text');
    }
    if (json.checks.length === 0) throw new Error('the explanation must cite at least one failed check');
    return { ok: true, value: { text: json.text.trim(), checks: json.checks.map((c) => c.trim()) } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function verifyExplanation(out: HoldExplanation, input: ExplainHoldInput): string[] {
  const problems: string[] = [];
  const failed = new Set(input.failedChecks.map((c) => c.name));
  const unknown = out.checks.filter((c) => !failed.has(c));
  if (unknown.length) problems.push(`cites checks that did not fail: ${unknown.join(', ')}`);
  if (out.text.length > MAX_EXPLANATION_CHARS) problems.push(`longer than ${MAX_EXPLANATION_CHARS} characters`);
  // Only figures from the invoice number, the supplier or the failed checks.
  const unsourced = unsourcedFigures(out.text, `${input.invoiceNo}\n${input.supplier}\n${allowedFigures(input.failedChecks)}`);
  if (unsourced.length) problems.push(`unsourced figures ${unsourced.join(', ')}`);
  return problems;
}

export const explainHold: AgentTask<ExplainHoldInput, HoldExplanation> = {
  name: 'explain_hold',
  version: 'explain_hold@1',
  route: 'writer',
  render: (input) => ({ system: HOLD_EXPLAINER, user: holdMessage(input.invoiceNo, input.supplier, input.failedChecks) }),
  schema: EXPLAIN_HOLD_SCHEMA,
  parse: (raw) => parseExplanation(raw),
  verify: (out, input) => verifyExplanation(out, input),
};
