import { getCachedMenuItems } from './menuCache';
import { db } from './data';
import { computeTotals, type NewOrderDiscount, type PricedLine } from '../shared/orderTotals';
import type { TaxRates } from '../shared/types';
import { estimateEditedLines, pricedLine, pricedLineFrom, type MenuRow } from './menuPricingCore';

export { pricedLine, ratesFromTotals, type MenuRow } from './menuPricingCore';

/**
 * orderPricing.ts: how one menu item is priced on this computer (its own tax,
 * else its category's, else the default), for New order's estimate and for
 * the estimate of a queued phone order (docs/ORDER_QUEUE.md). The database
 * recalculates tax and total when it saves the order.
 */

/** The menu cache by item id. */
export function menuById(): Map<string, MenuRow> {
  const menu = new Map<string, MenuRow>();
  for (const it of getCachedMenuItems().items) menu.set(String(it.id), it);
  return menu;
}

/** Estimated totals of a cart from the menu cache; items no longer on it are left out. */
export function estimateTotals(
  items: { menuItemId: string; quantity: number }[],
  isPickup: boolean,
  rates: TaxRates,
): { subtotal: number; tax: number; containerCharge: number; total: number } {
  const menu = menuById();
  const lines: PricedLine[] = [];
  for (const i of items) {
    const m = menu.get(String(i.menuItemId));
    const qty = Math.floor(Number(i.quantity));
    if (m && Number.isFinite(qty) && qty > 0) lines.push(pricedLine(m, qty, rates));
  }
  const t = computeTotals(lines, isPickup);
  return { subtotal: t.subtotal, tax: t.tax, containerCharge: t.containerCharge, total: t.total };
}

/**
 * One line of an order already in the database, priced at the line's own unit price (the menu may have
 * changed since) with this computer's tax and packaging for the dish; a dish no longer on the menu gets
 * the default tax rate and no packaging.
 */
export function pricedLineAt(menuItemId: string, unitPrice: number, quantity: number, rates: TaxRates): PricedLine {
  return pricedLineFrom(menuById(), menuItemId, unitPrice, quantity, rates);
}

// ---------------------------------------------------------------------------
// Estimates of orders edited offline (docs/OFFLINE_EDITS.md "Re-pricing offline", 2026-12-12)

let lastRates: TaxRates | null = null;

/** Keeps the tax rates of a successful read, for estimates made later when they cannot be read. */
export function rememberTaxRates(rates: TaxRates): TaxRates {
  lastRates = rates;
  return rates;
}

/**
 * Tax rates for an offline estimate: read as usual (this computer's copy while offline), else the
 * last ones read in this run of the app, else null. Never throws.
 */
export async function taxRatesForEstimates(): Promise<TaxRates | null> {
  try {
    return rememberTaxRates(await db.orderEntry.getTaxRates());
  } catch (err) {
    if (!lastRates) console.warn(`[pricing] tax rates not available for estimates: ${err instanceof Error ? err.message : String(err)}`);
    return lastRates;
  }
}

/** Estimated totals of a queued order after an offline edit, from the menu cache (menuPricingCore.estimateEditedLines). */
export function estimateEditedOrder(
  items: { menuItemId: string; quantity: number; unitPrice?: number }[],
  isPickup: boolean,
  rates: TaxRates,
  discount: NewOrderDiscount | null,
): ReturnType<typeof estimateEditedLines> {
  return estimateEditedLines(menuById(), items, isPickup, rates, discount);
}
