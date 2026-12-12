import { getCachedMenuItems } from './menuCache';
import { applyDiscount, computeTotals, type NewOrderDiscount, type PricedLine } from '../shared/orderTotals';
import type { TaxRates } from '../shared/types';

/**
 * orderPricing.ts: how one menu item is priced on this computer (its own tax,
 * else its category's, else the default), for New order's estimate and for
 * the estimate of a queued phone order (docs/ORDER_QUEUE.md). The database
 * recalculates tax and total when it saves the order.
 */

export type MenuRow = Record<string, unknown>;

/** The menu cache by item id. */
export function menuById(): Map<string, MenuRow> {
  const menu = new Map<string, MenuRow>();
  for (const it of getCachedMenuItems().items) menu.set(String(it.id), it);
  return menu;
}

export function pricedLine(m: MenuRow, quantity: number, rates: TaxRates): PricedLine {
  // The item's own tax replaces the category rate; older items without one fall back to it.
  const itemRate =
    m.tax_rate_percent !== null && m.tax_rate_percent !== undefined && Number.isFinite(Number(m.tax_rate_percent))
      ? { name: String(m.tax_name ?? 'GST'), ratePercent: Number(m.tax_rate_percent) }
      : null;
  const rate = itemRate ?? (m.category_id ? rates.byCategory[String(m.category_id)] : undefined) ?? rates.defaultRate;
  return {
    priceIncludesTax: itemRate !== null && m.price_includes_tax === true,
    unitPrice: Number(m.price),
    quantity,
    containerPercent: Number(m.container_charge ?? 0) || 0,
    taxName: rate.name,
    taxPercent: rate.ratePercent,
  };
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
 * Estimated totals of a cart with a discount, for a queued order that was edited offline
 * (docs/OFFLINE_EDITS.md); the database works out the final ones when it sends the edit.
 */
export function estimateDiscounted(
  items: { menuItemId: string; quantity: number }[],
  isPickup: boolean,
  rates: TaxRates,
  discount: NewOrderDiscount | null,
): { subtotal: number; tax: number; containerCharge: number; discountAmount: number; total: number } {
  const menu = menuById();
  const lines: PricedLine[] = [];
  for (const i of items) {
    const m = menu.get(String(i.menuItemId));
    const qty = Math.floor(Number(i.quantity));
    if (m && Number.isFinite(qty) && qty > 0) lines.push(pricedLine(m, qty, rates));
  }
  const t = applyDiscount(computeTotals(lines, isPickup), discount);
  return { subtotal: t.subtotal, tax: t.tax, containerCharge: t.containerCharge, discountAmount: t.discount, total: t.total };
}

/**
 * One line of an order already in the database, priced at the line's own unit price (the menu may have
 * changed since) with this computer's tax and packaging for the dish; a dish no longer on the menu gets
 * the default tax rate and no packaging.
 */
export function pricedLineAt(menuItemId: string, unitPrice: number, quantity: number, rates: TaxRates): PricedLine {
  const m = menuById().get(String(menuItemId));
  if (m) return { ...pricedLine(m, quantity, rates), unitPrice };
  return {
    unitPrice,
    quantity,
    containerPercent: 0,
    taxName: rates.defaultRate.name,
    taxPercent: rates.defaultRate.ratePercent,
  };
}
