# ADR 004: Money and quantity types

**Status:** accepted (2026-12-02) · **Epic:** [E01](../epics/E01-domain-extraction.md)

## Context
The prototype stores amounts as JavaScript floats (`parseRsd` → `Number`, `round2`), with 0.01 tolerances in `line_total` and `invoice_total`. Fine for a demo, not acceptable once real payments are prepared from these numbers.

## Options
1. **Amounts as integer para (bigint minor units), quantities and unit prices as decimals** (a decimal library). Exact sums, explicit rounding points.
2. **Decimals everywhere.** Simpler to reason about, slower, easy to forget to round.
3. **Keep floats and round at the end.** Cheapest, but rounding bugs show up in totals and claims.

## Recommendation
Option 1.
- A branded `Minor` type for amounts, carrying a currency code, so regional expansion is possible later.
- Decimals for quantities and unit prices.
- The VAT rounding rule (per line or per document) is documented in one place and matched to what SEF UBL totals do (**verify**).

## Consequences
- `round2`, `withVat`, `parseRsd` and the analytics sums are rewritten.
- The pinned figures in `test/` must still come out the same. That is the acceptance test for this change.
