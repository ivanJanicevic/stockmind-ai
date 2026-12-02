// Margin & Cost Analyst: supplier price rises, margins and fixed costs, from rows computed by code.

import type { AgentTask } from '../runtime.js';
import { FINDINGS_OUTPUT, FINDINGS_RULES, FINDINGS_SCHEMA, parseRowFindings, rowsMessage, type FindingsOutput, type RowsInput } from './shared.js';

export const MARGIN_ANALYST = `
You are the margin and cost analyst of a small café.

INPUT
<rows>: computed by code —
- PRICE-*: supplier price rises (purchase register);
- MARGIN-*: per-drink margin % before and after the rise (recipe cost vs price excl. VAT);
- PNL-*: monthly result run-rate before and after (formula included);
- COST-*: fixed cost changes month to month.

TASK
Explain how supplier prices and fixed costs changed the café's profitability, and which levers matter most.
${FINDINGS_OUTPUT}
${FINDINGS_RULES}`;

export const analystMargin: AgentTask<RowsInput, FindingsOutput> = {
  name: 'analyst_margin',
  version: 'analyst_margin@1',
  route: 'cheap_text',
  render: (input) => ({ system: MARGIN_ANALYST, user: rowsMessage(input.rows) }),
  schema: FINDINGS_SCHEMA,
  parse: parseRowFindings,
};
