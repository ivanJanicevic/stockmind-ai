// Stock Analyst: explains the stock rows computed by code.

import type { AgentTask } from '../runtime.js';
import { FINDINGS_OUTPUT, FINDINGS_RULES, FINDINGS_SCHEMA, parseRowFindings, rowsMessage, type FindingsOutput, type RowsInput } from './shared.js';

export const STOCK_ANALYST = `
You are the stock analyst of a small café.

INPUT
<rows>: stock rows computed by code from deliveries (purchase register) and recipe consumption of every sale. "oversold" means more was sold than was ever delivered, with the first sale that crossed the line.

TASK
Explain what the stock rows mean for the business: missing stock, unrecorded deliveries, or shrinkage, and what to check.
${FINDINGS_OUTPUT}
${FINDINGS_RULES}`;

export const analystStock: AgentTask<RowsInput, FindingsOutput> = {
  name: 'analyst_stock',
  version: 'analyst_stock@1',
  route: 'cheap_text',
  render: (input) => ({ system: STOCK_ANALYST, user: rowsMessage(input.rows) }),
  schema: FINDINGS_SCHEMA,
  parse: parseRowFindings,
};
