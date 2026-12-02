// Invoice Clerk: reads one supplier invoice ("faktura") as printed.

import { parseInvoice, verifyInvoice, type InvoiceDoc } from '../../../domain/src/documents.js';
import type { AgentTask } from '../runtime.js';
import { COMMON_RULES, documentMessage, num, obj, sourcedNum, sourcedStr, str, type DocumentInput } from './shared.js';

export const INVOICE_CLERK = `
You are the invoice clerk of a small Serbian café's accounts payable desk.

INPUT
One supplier invoice ("faktura"), as text, between <document> tags.

TASK
Read the header and every invoice line exactly as printed.

OUTPUT
{
  "invoiceNumber":   { "value", "quote" }  // "Račun broj"
  "supplierName":    { "value", "quote" }
  "supplierPib":     { "value", "quote" }  // supplier's PIB (the first PIB, not the buyer's)
  "supplierAccount": { "value", "quote" }  // "Tekući račun"
  "issueDate":       { "value", "quote" }  // "Datum izdavanja"
  "dueDate":         { "value", "quote" }  // "Rok plaćanja"
  "deliveryNote":    { "value", "quote" }  // "Po otpremnici br."
  "totalAmount":     { "value": number, "quote" }  // "Za uplatu RSD"
  "lines": [ { "code", "name", "quantity", "unit", "unitPrice" (excl. VAT), "vatRate", "lineTotal" (incl. VAT), "quote": the whole printed row } ]
}
// "name" is the whole item name as printed, including a pack size in it: "Espresso kafa u zrnu 1 kg".
// "quantity" is the "Kol." column and "unit" the "JM" column right after it ("kom", "kut"), never a size from the name.
// Example: "1. ZP-ESP-1000 Espresso kafa u zrnu 1 kg 22 kom 2.450,00 0% 20 64.680,00" → name "Espresso kafa u zrnu 1 kg", quantity 22, unit "kom".

RULES${COMMON_RULES}`;

export const INVOICE_SCHEMA = obj({
  invoiceNumber: sourcedStr,
  supplierName: sourcedStr,
  supplierPib: sourcedStr,
  supplierAccount: sourcedStr,
  issueDate: sourcedStr,
  dueDate: sourcedStr,
  deliveryNote: sourcedStr,
  totalAmount: sourcedNum,
  lines: { type: 'array', items: obj({ code: str, name: str, quantity: num, unit: str, unitPrice: num, vatRate: num, lineTotal: num, quote: str }) },
});

export const extractInvoice: AgentTask<DocumentInput, InvoiceDoc> = {
  name: 'extract_invoice',
  version: 'extract_invoice@1',
  route: 'vision_extract',
  render: (input) => ({ system: INVOICE_CLERK, user: documentMessage(input.file, input.text) }),
  schema: INVOICE_SCHEMA,
  parse: (raw) => parseInvoice(raw),
  verify: (out, input) => verifyInvoice(out, input.text),
};
