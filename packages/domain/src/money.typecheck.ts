// Type-level test (ADR 004): compilation fails if a money field in the public
// domain types is typed `number`. Checked by `npm run typecheck`; nothing here
// runs. Percentages, ratios and quantity estimates may stay numbers.

import type { MarginRow, PnlRow, CostChangeRow, PriceChangeRow } from './analytics.js';
import type { Check, MissingDocument, Policy, Revision } from './ap.js';
import type { Cost, Product, Purchase, Sale } from './dataset.js';
import type { InvoiceDoc, InvoiceLine, NoteLine } from './documents.js';
import type { PaymentOrder } from './payments.js';
import type { NoteLot, ProfitRow, PromotionRow, LotRow, SalesPeriodRow } from './planning.js';
import type { ReportInput } from './report.js';

// The keys of K whose type (ignoring null/undefined) includes `number`.
type NumberTyped<T, K extends keyof T> = { [P in K]: [Extract<NonNullable<T[P]>, number>] extends [never] ? never : P }[K];
type NoNumbers<T extends never> = T;

export type MoneyFieldsAreNotNumbers = [
  NoNumbers<NumberTyped<InvoiceLine, 'quantity' | 'unitPrice' | 'lineTotal'>>,
  NoNumbers<NumberTyped<InvoiceDoc['totalAmount'], 'value'>>,
  NoNumbers<NumberTyped<NoteLine, 'quantity'>>,
  NoNumbers<NumberTyped<Sale, 'qty' | 'unitPrice' | 'amount'>>,
  NoNumbers<NumberTyped<Purchase, 'qty' | 'price' | 'totalInclVat'>>,
  NoNumbers<NumberTyped<Cost, 'net'>>,
  NoNumbers<NumberTyped<Product, 'price'>>,
  NoNumbers<NumberTyped<Check, 'impactRsd'>>,
  NoNumbers<NumberTyped<Revision, 'atStakeRsd'>>,
  NoNumbers<NumberTyped<Policy, 'approvalLimitRsd' | 'priceTolerancePara' | 'amountTolerancePara'>>,
  NoNumbers<NumberTyped<MissingDocument, 'totalInclVat'>>,
  NoNumbers<NumberTyped<PaymentOrder, 'amount'>>,
  NoNumbers<NumberTyped<PriceChangeRow, 'from' | 'to'>>,
  NoNumbers<NumberTyped<MarginRow, 'netPrice' | 'costBefore' | 'costAfter'>>,
  NoNumbers<NumberTyped<PnlRow, 'netSales' | 'cogs' | 'grossMargin' | 'fixedCosts' | 'monthlyResult'>>,
  NoNumbers<NumberTyped<CostChangeRow, 'before' | 'after' | 'delta'>>,
  NoNumbers<NumberTyped<SalesPeriodRow, 'grossRevenue' | 'netRevenue'>>,
  NoNumbers<NumberTyped<ProfitRow, 'netRevenue' | 'costOfGoods' | 'grossProfit' | 'avgProfitPerUnit' | 'currentProfitPerUnit'>>,
  NoNumbers<NumberTyped<NoteLot, 'quantity'>>,
  NoNumbers<NumberTyped<LotRow, 'costAtRisk'>>,
  NoNumbers<NumberTyped<PromotionRow, 'costAtRisk' | 'netPricePerUnit' | 'costPerUnit'>>,
  NoNumbers<NumberTyped<ReportInput, 'limitRsd' | 'paymentTotal'>>,
];

// Any field named like an amount (…Rsd, …Para, amount, …Total, …Amount) in
// these types must not be a number either, so a new one can't slip in.
type AmountKeys<T> = Extract<keyof T, `${string}Rsd` | `${string}Para` | 'amount' | `${string}Total` | `${string}Amount`>;
export type AmountNamedFieldsAreNotNumbers = [
  NoNumbers<NumberTyped<InvoiceLine, AmountKeys<InvoiceLine>>>,
  NoNumbers<NumberTyped<Sale, AmountKeys<Sale>>>,
  NoNumbers<NumberTyped<Check, AmountKeys<Check>>>,
  NoNumbers<NumberTyped<Revision, AmountKeys<Revision>>>,
  NoNumbers<NumberTyped<Policy, AmountKeys<Policy>>>,
  NoNumbers<NumberTyped<MissingDocument, AmountKeys<MissingDocument>>>,
  NoNumbers<NumberTyped<PaymentOrder, AmountKeys<PaymentOrder>>>,
  NoNumbers<NumberTyped<ReportInput, AmountKeys<ReportInput>>>,
];
