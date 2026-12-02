// The prototype's view of the agent tasks in packages/agents: prompts, JSON
// Schemas (Mozaik structured output) and message builders live there, one
// module per task. The Mozaik wiring stays in src/index.ts.

import { claimsWriterPrompt, digest, draftClaim, extractInvoice, extractNote, FINDINGS_SCHEMA } from '../packages/agents/src/index.js';

export {
  INVENTORY_PLANNER,
  INVOICE_CLERK,
  MARGIN_ANALYST,
  RECEIVING_CLERK,
  REVIEWER,
  SALES_ANALYST,
  STOCK_ANALYST,
  claimMessage,
  documentMessage,
  reviewMessage,
  rowsMessage,
} from '../packages/agents/src/index.js';

export interface OutputFormat {
  name: string;
  schema: Record<string, unknown>;
}

// `company` signs the draft.
export const claimsWriter = (company: string) => claimsWriterPrompt(`Računovodstvo, ${company}`);

export const INVOICE_OUTPUT: OutputFormat = { name: 'invoice_extraction', schema: extractInvoice.schema };
export const NOTE_OUTPUT: OutputFormat = { name: 'delivery_note_extraction', schema: extractNote.schema };
// The three analysts and the planner share one findings schema.
export const FINDINGS_OUTPUT_FORMAT: OutputFormat = { name: 'findings', schema: FINDINGS_SCHEMA };
export const REVIEW_OUTPUT: OutputFormat = { name: 'review', schema: digest.schema };
export const CLAIM_OUTPUT: OutputFormat = { name: 'claim', schema: draftClaim.schema };
