// Price-list clerk (E07-T6): reads one supplier price list ("cenovnik") from
// its PDF text layer. It only reads: code verifies every value against the
// text (checkPriceList), and the rows become price-list lines only after a
// person confirms them (packages/db repositories/priceListProposals.ts). Only
// the net price; rebates and discount tiers are not read.

import { parsePriceList, verifyPriceList, type PriceListDoc } from '../../../domain/src/documents.js';
import type { AgentTask } from '../runtime.js';
import { COMMON_RULES, documentMessage, obj, sourcedNum, sourcedStr, type DocumentInput } from './shared.js';

export const PRICE_LIST_CLERK = `
You are the price-list clerk of a small Serbian café's accounts payable desk.

INPUT
One supplier price list ("cenovnik"), as text, between <document> tags.

TASK
Read every priced item row exactly as printed: the supplier's code, the name, the unit, the price excluding VAT, the VAT rate, and the date the price is valid from where one is printed.

OUTPUT
{
  "rows": [ {
    "code":      { "value", "quote" }  // the supplier's item code ("Šifra")
    "name":      { "value", "quote" }  // the whole item name as printed
    "unit":      { "value", "quote" }  // "JM": "kom", "kg", "l"; value "" and quote "" if no unit is printed
    "price":     { "value": number, "quote" }  // unit price excl. VAT ("Cena bez PDV")
    "vatRate":   { "value": number, "quote" }  // percent: printed "20%" → 20
    "validFrom": { "value", "quote" }  // "Važi od"; value "" and quote "" if no date is printed
  } ]
}
// Every "quote" is one whole line of the document, copied in full. "code", "name" and "price" quote the item's own row.
// "unit", "vatRate" and "validFrom" quote the item's row, or the header line that applies to it ("Važi od 01.01.2027", "PDV 20%").

RULES
- One row per printed item row that has a code. Skip rows without a code, totals, notes and headers.
- Read the price excluding VAT only. Never read a price including VAT, a rebate, a discount or a quantity tier as the price.${COMMON_RULES}`;

export const PRICE_LIST_SCHEMA = obj({
  rows: { type: 'array', items: obj({ code: sourcedStr, name: sourcedStr, unit: sourcedStr, price: sourcedNum, vatRate: sourcedNum, validFrom: sourcedStr }) },
});

export const extractPriceList: AgentTask<DocumentInput, PriceListDoc> = {
  name: 'extract_price_list',
  version: 'extract_price_list@1',
  route: 'vision_extract',
  render: (input) => ({ system: PRICE_LIST_CLERK, user: documentMessage(input.file, input.text) }),
  schema: PRICE_LIST_SCHEMA,
  parse: (raw) => parsePriceList(raw),
  verify: (out, input) => verifyPriceList(out, input.text),
};
