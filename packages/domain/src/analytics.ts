// Deterministic business analytics on the café dataset. The LLM analysts only
// interpret these rows; every figure they may mention comes from here, and
// every row lists the source lines it was computed from.

import { chronological, FILES, ref, salesSpan, type Dataset, type Material, type Purchase } from './dataset.js';
import { addDays, daysBetween } from './dates.js';
import { Decimal, minor, netOf, round2, sumMinor, toDecimal, toMinor, toRsdNumber, type Minor } from './money.js';
import { uniqueRefs, type SourceRef } from './sources.js';

const daysInclusive = (from: string, to: string) => daysBetween(from, to) + 1;

const matches = (m: Material, p: Purchase) =>
  m.supplierCodes.length ? m.supplierCodes.includes(p.supplierCode) : p.name === m.noteName;

// Latest purchase of a material on or before `date` (the price in force then).
function priceRow(ds: Dataset, m: Material, date: string): Purchase | undefined {
  return ds.purchases.filter((p) => matches(m, p) && p.date <= date).sort((a, b) => a.date.localeCompare(b.date) || a.line - b.line).at(-1);
}

// Recipe cost of one unit sold, excl. VAT: Σ recipe qty × purchase price ÷ factor.
export function unitCost(ds: Dataset, code: number, date: string): { cost: Decimal; sources: SourceRef[]; missing: string[] } {
  let cost = new Decimal(0);
  const sources: SourceRef[] = [];
  const missing: string[] = [];
  for (const part of ds.recipes.get(code) ?? []) {
    const m = ds.materials.get(part.material);
    const row = m && priceRow(ds, m, date);
    if (!m || !row) {
      missing.push(part.material);
      continue;
    }
    cost = cost.plus(new Decimal(part.qty).times(row.price).dividedBy(m.factor));
    sources.push(ref(FILES.purchases, row.line));
  }
  return { cost, sources, missing };
}

export interface StockRow {
  id: string;
  item: string;
  unit: string;
  delivered: number;
  used: number;
  remaining: number;
  oversold: boolean;
  firstOversell?: { line: number; receipt: string; date: string; time: string; used: number; delivered: number };
  sources: SourceRef[];
}

// Recipe consumption vs deliveries received so far (the purchase register
// carries the delivered quantities). Selling more than was delivered means
// stock is missing from the books. Sales of all given locations are compared
// with company-wide deliveries (the purchase register carries no location).
export function stockCheck(ds: Dataset): StockRow[] {
  const used = new Map<string, number>();
  const firstOversell = new Map<string, StockRow['firstOversell']>();
  const deliveredBy = (m: Material, date: string) =>
    ds.purchases.filter((p) => matches(m, p) && p.date <= date).reduce((sum, p) => sum + p.qty.toNumber() * m.factor, 0);

  for (const sale of chronological(ds.sales)) {
    for (const part of ds.recipes.get(sale.code) ?? []) {
      const total = (used.get(part.material) ?? 0) + sale.qty.toNumber() * part.qty;
      used.set(part.material, total);
      const m = ds.materials.get(part.material);
      if (!m || firstOversell.has(part.material)) continue;
      const delivered = deliveredBy(m, sale.businessDay);
      if (total > delivered + 1e-9) {
        firstOversell.set(part.material, { line: sale.line, receipt: sale.receipt, date: sale.date, time: sale.time, used: round2(total), delivered: round2(delivered) });
      }
    }
  }

  return [...used.entries()].map(([key, usedQty]) => {
    const m = ds.materials.get(key)!;
    const deliveries = ds.purchases.filter((p) => matches(m, p));
    const delivered = deliveries.reduce((sum, p) => sum + p.qty.toNumber() * m.factor, 0);
    const first = firstOversell.get(key);
    return {
      // Raw materials by key (STOCK-kafa_espresso), bottled items by supplier code (STOCK-OPT-STW-025).
      id: `STOCK-${m.key === m.noteName ? (m.supplierCodes[0] ?? m.key) : m.key}`,
      item: m.noteName,
      unit: m.unit,
      delivered: round2(delivered),
      used: round2(usedQty),
      remaining: round2(delivered - usedQty),
      oversold: first !== undefined,
      ...(first ? { firstOversell: first } : {}),
      sources: [...deliveries.map((p) => ref(FILES.purchases, p.line)), ...(first ? [ref(FILES.sales, first.line)] : [])],
    };
  });
}

export interface TrendRow {
  id: string;
  code: number;
  name: string;
  weeks: number[]; // full 7-day weeks from the first business day with sales
  partialWeek: number;
  changePct: number | null; // last full week vs first
  priceUnchanged: boolean;
  flagged: boolean;
  sources: SourceRef[];
}

// Flag: ≥ 20 sold in week 1, last full week down ≥ 50 %, price never changed.
export function weeklyTrend(ds: Dataset): TrendRow[] {
  const { first: start, last } = salesSpan(ds.sales);
  const fullWeeks = Math.floor(daysInclusive(start, last) / 7);
  const sales = chronological(ds.sales);
  return ds.products.map((p) => {
    const rows = sales.filter((s) => s.code === p.code);
    const weeks = Array<number>(fullWeeks).fill(0);
    let partialWeek = 0;
    for (const s of rows) {
      const week = Math.floor(daysBetween(start, s.businessDay) / 7);
      if (week < fullWeeks) weeks[week] = (weeks[week] ?? 0) + s.qty.toNumber();
      else partialWeek += s.qty.toNumber();
    }
    const first = weeks[0]!;
    const last = weeks.at(-1)!;
    const changePct = first ? round2(((last - first) / first) * 100) : null;
    const priceUnchanged = new Set(rows.map((s) => s.unitPrice.toString())).size <= 1;
    return {
      id: `TREND-${p.code}`,
      code: p.code,
      name: p.name,
      weeks,
      partialWeek,
      changePct,
      priceUnchanged,
      flagged: first >= 20 && changePct !== null && changePct <= -50 && priceUnchanged,
      // No sales: the zero comes from the whole POS export.
      sources: [rows.length ? ref(FILES.sales, `${rows[0]!.line}..${rows.at(-1)!.line} (${rows.length} rows, code ${p.code})`) : ref(FILES.sales)],
    };
  });
}

export interface PriceChangeRow {
  id: string;
  item: string;
  date: string;
  invoiceNo: string;
  from: Decimal; // unit price excl. VAT
  to: Decimal;
  changePct: number;
  sources: SourceRef[];
}

// First purchase-price increase per material and supplier (excl. VAT).
// Compared per supplier code: two suppliers' list prices are not a price rise.
export function priceChanges(ds: Dataset): PriceChangeRow[] {
  const rows: PriceChangeRow[] = [];
  for (const m of ds.materials.values()) {
    const codes = [...new Set(ds.purchases.filter((p) => matches(m, p)).map((p) => p.supplierCode))];
    for (const code of codes) {
      const history = ds.purchases.filter((p) => matches(m, p) && p.supplierCode === code).sort((a, b) => a.date.localeCompare(b.date) || a.line - b.line);
      for (let i = 1; i < history.length; i++) {
        const before = history[i - 1]!;
        const after = history[i]!;
        if (after.price.gt(before.price)) {
          rows.push({
            id: `PRICE-${m.key}${codes.length > 1 ? `-${code}` : ''}`,
            item: m.noteName,
            date: after.date,
            invoiceNo: after.invoiceNo,
            from: before.price,
            to: after.price,
            changePct: round2(after.price.minus(before.price).dividedBy(before.price).times(100)),
            sources: [ref(FILES.purchases, before.line), ref(FILES.purchases, after.line)],
          });
          break;
        }
      }
    }
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

// The analysis splits the period at the first supplier price rise.
export const splitDate = (ds: Dataset) => priceChanges(ds)[0]?.date ?? salesSpan(ds.sales).last;

export interface MarginRow {
  id: string;
  code: number;
  name: string;
  netPrice: Minor;
  costBefore: Minor;
  costAfter: Minor;
  marginBeforePct: number;
  marginAfterPct: number;
  flagged: boolean;
  sources: SourceRef[];
}

// Margin % = (price excl. VAT − recipe cost) ÷ price excl. VAT, before the
// split vs at the end of the period. Flag a drop of at least 1 point.
export function unitMargins(ds: Dataset, split = splitDate(ds)): MarginRow[] {
  const beforeDate = addDays(split, -1);
  const endDate = salesSpan(ds.sales).last;
  return ds.products.map((p) => {
    const netPrice = netOf(p.price, p.vatRate);
    const before = unitCost(ds, p.code, beforeDate);
    const after = unitCost(ds, p.code, endDate);
    const marginBeforePct = netPrice.minus(before.cost).dividedBy(netPrice).times(100);
    const marginAfterPct = netPrice.minus(after.cost).dividedBy(netPrice).times(100);
    return {
      id: `MARGIN-${p.code}`,
      code: p.code,
      name: p.name,
      netPrice: toMinor(netPrice),
      costBefore: toMinor(before.cost),
      costAfter: toMinor(after.cost),
      marginBeforePct: round2(marginBeforePct),
      marginAfterPct: round2(marginAfterPct),
      // Only compare when every ingredient had a purchase price on both dates.
      flagged: !before.missing.length && !after.missing.length && marginBeforePct.minus(marginAfterPct).gte(1),
      // No recipe or no purchase price: the gap is in the recipes.
      sources: uniqueRefs([...before.sources, ...after.sources, ...(before.sources.length || after.sources.length ? [] : [ref(FILES.recipes)])]),
    };
  });
}

export interface PnlRow {
  id: string;
  period: string;
  from: string;
  to: string;
  days: number;
  netSales: Minor;
  cogs: Minor;
  grossMargin: Minor;
  fixedCosts: Minor;
  costMonth: string;
  monthlyResult: Minor;
  formula: string;
  sources: SourceRef[];
}

export interface CostChangeRow {
  id: string;
  category: string;
  before: Minor;
  after: Minor;
  delta: Minor;
  sources: SourceRef[];
}

// Monthly result run-rate = (gross margin ÷ days) × 30 − that month's fixed
// costs (excl. VAT). Net sales include refunds; COGS uses the recipe cost in
// force on each sale date.
export function periodResult(ds: Dataset, split = splitDate(ds)): { pnl: PnlRow[]; costChanges: CostChangeRow[] } {
  const { first, last } = salesSpan(ds.sales);
  const sales = chronological(ds.sales);
  const periods = [
    { id: 'PNL-BEFORE', period: 'before price rise', from: first, to: addDays(split, -1) },
    { id: 'PNL-AFTER', period: 'after price rise', from: split, to: last },
  ];
  const costCache = new Map<string, Decimal>();
  const costOf = (code: number, date: string) => {
    const key = `${code}|${date}`;
    if (!costCache.has(key)) costCache.set(key, unitCost(ds, code, date).cost);
    return costCache.get(key)!;
  };

  const pnl = periods.map(({ id, period, from, to }) => {
    const rows = sales.filter((s) => s.businessDay >= from && s.businessDay <= to);
    const netSales = rows.reduce((sum, s) => sum.plus(netOf(s.amount, s.vatRate)), new Decimal(0));
    const cogs = rows.reduce((sum, s) => sum.plus(s.qty.times(costOf(s.code, s.businessDay))), new Decimal(0));
    const days = daysInclusive(from, to);
    const costMonth = from.slice(0, 7);
    const monthCosts = ds.costs.filter((c) => c.month === costMonth);
    const fixedCosts = sumMinor(monthCosts.map((c) => c.net));
    const grossMargin = netSales.minus(cogs);
    return {
      id,
      period,
      from,
      to,
      days,
      netSales: toMinor(netSales),
      cogs: toMinor(cogs),
      grossMargin: toMinor(grossMargin),
      fixedCosts,
      costMonth,
      monthlyResult: toMinor(grossMargin.dividedBy(days).times(30).minus(toDecimal(fixedCosts))),
      formula: `(${toRsdNumber(toMinor(grossMargin))} / ${days}) × 30 − ${toRsdNumber(fixedCosts)}`,
      sources: [
        ref(FILES.sales, `${rows[0]!.line}..${rows.at(-1)!.line} (${rows.length} rows)`),
        ...monthCosts.map((c) => ref(FILES.costs, c.line)),
      ],
    };
  });

  const [before, after] = pnl.map((p) => ds.costs.filter((c) => c.month === p.costMonth));
  const categories = [...new Set([...before!, ...after!].map((c) => c.category))];
  const costChanges = categories
    .map((category) => {
      const b = before!.filter((c) => c.category === category);
      const a = after!.filter((c) => c.category === category);
      const sum = (rows: typeof b) => sumMinor(rows.map((c) => c.net));
      return {
        id: `COST-${category}`,
        category,
        before: sum(b),
        after: sum(a),
        delta: minor(sum(a) - sum(b)),
        sources: [...b, ...a].map((c) => ref(FILES.costs, c.line)),
      };
    })
    .filter((c) => c.delta !== 0n);

  return { pnl, costChanges };
}
