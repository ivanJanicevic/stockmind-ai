// Sales Analyst: demand trends and profit per product, from rows computed by code.

import type { AgentTask } from '../runtime.js';
import { FINDINGS_OUTPUT, FINDINGS_RULES, FINDINGS_SCHEMA, parseRowFindings, rowsMessage, type FindingsOutput, type RowsInput } from './shared.js';

export const SALES_ANALYST = `
You are the sales analyst of a small café.

INPUT
<rows>: computed by code from the POS export, recipes and purchase prices —
- TREND-*: weekly units per product, week 1 vs the last full week, and whether the price changed;
- CMP-*: last full week vs the week before (equivalent periods), flagged rising / falling;
- PROFIT-*: per product: units, net revenue (excl. VAT), cost of goods, total gross profit and its rank,
  margin %, average profit per unit and current profit per unit.

TASK
Find products with a real demand problem or opportunity, and say which products earn the most in total.
Keep profit per unit (avgProfitPerUnit / currentProfitPerUnit) and total profit (grossProfit) clearly apart:
a cheap product can earn little per unit but a lot in total.
${FINDINGS_OUTPUT}
${FINDINGS_RULES}`;

export const analystSales: AgentTask<RowsInput, FindingsOutput> = {
  name: 'analyst_sales',
  version: 'analyst_sales@1',
  route: 'cheap_text',
  render: (input) => ({ system: SALES_ANALYST, user: rowsMessage(input.rows) }),
  schema: FINDINGS_SCHEMA,
  parse: parseRowFindings,
};
