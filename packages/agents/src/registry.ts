// Every agent task, by name.

import { analystMargin } from './tasks/analyst_margin.js';
import { analystSales } from './tasks/analyst_sales.js';
import { analystStock } from './tasks/analyst_stock.js';
import { digest } from './tasks/digest.js';
import { draftClaim } from './tasks/draft_claim.js';
import { extractInvoice } from './tasks/extract_invoice.js';
import { extractNote } from './tasks/extract_note.js';
import { extractPriceList } from './tasks/extract_price_list.js';
import { mapItems } from './tasks/map_items.js';
import { planner } from './tasks/planner.js';

export const TASKS = {
  extract_invoice: extractInvoice,
  extract_note: extractNote,
  extract_price_list: extractPriceList,
  map_items: mapItems,
  analyst_stock: analystStock,
  analyst_sales: analystSales,
  analyst_margin: analystMargin,
  planner,
  draft_claim: draftClaim,
  digest,
} as const;
