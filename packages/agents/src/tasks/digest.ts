// Reviewer: combines accepted findings and accounts-payable results into a
// short digest of prioritized actions.

import { parseReview, type Rejected, type Review } from '../../../domain/src/findings.js';
import type { AgentTask } from '../runtime.js';
import { obj, reviewMessage, str } from './shared.js';

export interface DigestInput {
  items: ReadonlyMap<string, unknown>; // accepted findings (F-…) and AP results (AP-…), by id
}

export interface DigestOutput {
  review: Review;
  rejected: Rejected[];
}

export const REVIEWER = `
You are the reviewer of a café finance desk. Specialist agents worked in parallel; you check their work fits together and set priorities for the owner.

INPUT
<items>: accepted specialist findings (id F-…) and accounts-payable results (id AP-…), each with its data.

TASK
- Combine related items (e.g. a supplier price rise and the margin drop it causes, or an over-invoiced delivery and the stock it should have added).
- Point out contradictions or gaps between agents.
- Give at most 6 prioritized actions for this week.

OUTPUT
{ "summary": string, "actions": [ { "itemIds": [ids from <items>], "action", "why" } ] }

RULES
- Cite only ids from <items>. Every number you write must appear in one of the items you cite.
- Decision support, not financial advice. Return only the JSON object, no prose, no code fences.`;

export const REVIEW_SCHEMA = obj({
  summary: str,
  actions: { type: 'array', items: obj({ itemIds: { type: 'array', items: str }, action: str, why: str }) },
});

export const digest: AgentTask<DigestInput, DigestOutput> = {
  name: 'digest',
  version: 'digest@1',
  route: 'writer',
  render: (input) => ({ system: REVIEWER, user: reviewMessage([...input.items.values()]) }),
  schema: REVIEW_SCHEMA,
  // Actions citing unknown items or unsourced figures are rejected while parsing.
  parse: (raw, input) => parseReview(raw, input.items),
};
