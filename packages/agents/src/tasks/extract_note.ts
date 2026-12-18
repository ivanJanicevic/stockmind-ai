// Receiving Clerk: reads one delivery note ("otpremnica") as printed.

import { parseNote, verifyNote, type NoteDoc } from '../../../domain/src/documents.js';
import type { AgentTask } from '../runtime.js';
import { COMMON_RULES, documentMessage, num, obj, sourcedStr, str, type DocumentInput } from './shared.js';

export const RECEIVING_CLERK = `
You are the receiving clerk of a small Serbian café. You record what was physically delivered.

INPUT
One delivery note ("otpremnica"), as text, between <document> tags.

TASK
Read the header and every delivered line exactly as printed.

OUTPUT
{
  "noteNumber":   { "value", "quote" }  // "OTPREMNICA br."
  "supplierPib":  { "value", "quote" }
  "deliveryDate": { "value", "quote" }  // date of the delivery note
  "lines": [ { "code", "name", "unit", "quantity", "expiryDate" ("Rok trajanja" as YYYY-MM-DD, "" if none), "quote": the whole printed row } ]
}
// "name" is the whole item name as printed, including a pack size in it: "Jelen pivo 0,5 l povratna boca".
// "unit" is the "JM" column and "quantity" the "Količina" column right after it ("kom 120"), never a number from the name or the note column ("6 gajbi x 20").

RULES${COMMON_RULES}`;

export const NOTE_SCHEMA = obj({
  noteNumber: sourcedStr,
  supplierPib: sourcedStr,
  deliveryDate: sourcedStr,
  lines: { type: 'array', items: obj({ code: str, name: str, unit: str, quantity: num, expiryDate: str, quote: str }) },
});

export const extractNote: AgentTask<DocumentInput, NoteDoc> = {
  name: 'extract_note',
  version: 'extract_note@1',
  route: 'vision_extract',
  render: (input) => ({ system: RECEIVING_CLERK, user: documentMessage(input.file, input.text) }),
  schema: NOTE_SCHEMA,
  parse: (raw) => parseNote(raw),
  verify: (out, input) => verifyNote(out, input.text),
};
