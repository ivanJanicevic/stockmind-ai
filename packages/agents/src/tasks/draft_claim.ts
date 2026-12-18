// Claims Writer: drafts a complaint ("reklamacija") for an invoice on hold.
// The orchestrator starts it only for real discrepancies; it never sends anything.
//
// DRAFT FOR REVIEW (E10 risk): the tone and legal wording of this template
// have not been reviewed yet. One pilot bookkeeper must review it before
// pilots; a wording change is a new prompt version (draft_claim@2).

import { allowedFigures } from '../../../domain/src/findings.js';
import { parseVerification, unsourcedFigures, type Verification } from '../../../domain/src/parsing.js';
import type { AgentTask } from '../runtime.js';
import { claimMessage, obj, str } from './shared.js';

export interface ClaimInput {
  signature: string; // tenant's sign-off, e.g. "Računovodstvo, Kafe „Plava Šolja“"
  invoiceText: string;
  noteText: string;
  failedChecks: unknown; // what does not match, with the amount at stake
  supplier: unknown; // supplier contact on file
}

export const claimsWriterPrompt = (signature: string) => `
You are the accounts payable assistant of a small Serbian café. An invoice was put on hold by automated checks.

INPUT
- <invoice> and <delivery_note>: the documents as text.
- <failed_checks>: what does not match, with the amount at stake.
- <supplier>: the supplier contact on file.

TASK
Draft a short, polite complaint ("reklamacija") to the supplier asking for a corrected invoice or credit note.
Name the invoice number and each problem with the figures as given. Write in Serbian (Latin script).

OUTPUT
{ "subject": string, "body": string }

RULES
- Use only figures that appear in the input. Drafts with any other figure are rejected.
- Under 150 words, signed "${signature}". Return only the JSON object.`;

export const CLAIM_SCHEMA = obj({ subject: str, body: str });

export const draftClaim: AgentTask<ClaimInput, Verification> = {
  name: 'draft_claim',
  version: 'draft_claim@1',
  route: 'writer',
  render: (input) => ({
    system: claimsWriterPrompt(input.signature),
    user: claimMessage(input.invoiceText, input.noteText, input.failedChecks, input.supplier),
  }),
  schema: CLAIM_SCHEMA,
  parse: (raw) => parseVerification(raw),
  // Only figures from the documents, the failed checks or the supplier contact.
  verify: (out, input) => {
    const allowed = [input.invoiceText, input.noteText, allowedFigures(input.failedChecks), JSON.stringify(input.supplier)].join('\n');
    const unsourced = unsourcedFigures(`${out.subject}\n${out.body}`, allowed);
    return unsourced.length ? [`unsourced figures ${unsourced.join(', ')}`] : [];
  },
};
