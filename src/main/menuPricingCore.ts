import { applyDiscount, computeTotals, type NewOrderDiscount, type PricedLine } from '../shared/orderTotals';
import type { TaxRates } from '../shared/types';

/**
 * menuPricingCore.ts: how one dish is priced on this computer (its own tax, else its category's, else the
 * default), with no database or Electron import so it is tested in plain Node (tests/queue/menuPricing.test.ts).
 * orderPricing.ts uses it with the menu cache. The database recalculates tax and total when it saves an order.
 */

export type MenuRow = Record<string, unknown>;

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

/**
 * One line at a given unit price (the price it was ordered at; the menu may have changed since) with the
 * dish's tax and packaging from the menu; a dish no longer on the menu gets the default tax rate and no packaging.
 */
export function pricedLineFrom(menu: Map<string, MenuRow>, menuItemId: string, unitPrice: number, quantity: number, rates: TaxRates): PricedLine {
  const m = menu.get(String(menuItemId));
  if (m) return { ...pricedLine(m, quantity, rates), unitPrice };
  return {
    unitPrice,
    quantity,
    containerPercent: 0,
    taxName: rates.defaultRate.name,
    taxPercent: rates.defaultRate.ratePercent,
  };
}

/**
 * When no tax rates can be had at all (none saved on this computer, none read in this run): the order's
 * own average rate as the default, so an offline edit still moves its total (docs/OFFLINE_EDITS.md).
 */
export function ratesFromTotals(t: { subtotal: number; tax: number }): TaxRates {
  const ratePercent = t.subtotal > 0 ? Math.round((t.tax / t.subtotal) * 10000) / 100 : 0;
  return { defaultRate: { name: 'GST', ratePercent, configured: false }, byCategory: {} };
}

/**
 * Estimated totals of a queued order after an offline edit (docs/OFFLINE_EDITS.md "Re-pricing offline"):
 * each dish at the price it was ordered at (`unitPrice` from the request, else the menu's price), with the
 * menu's tax and packaging, then the discount. A dish no longer on the menu keeps its own price at the
 * default tax rate instead of being left out; only a dish with no known price at all is left out.
 */
export function estimateEditedLines(
  menu: Map<string, MenuRow>,
  items: { menuItemId: string; quantity: number; unitPrice?: number }[],
  isPickup: boolean,
  rates: TaxRates,
  discount: NewOrderDiscount | null,
): { subtotal: number; tax: number; containerCharge: number; discountAmount: number; total: number } {
  const lines: PricedLine[] = [];
  for (const i of items) {
    const qty = Math.floor(Number(i.quantity));
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const m = menu.get(String(i.menuItemId));
    const own = Number(i.unitPrice);
    const menuPrice = m ? Number(m.price) : NaN;
    const price = i.unitPrice !== undefined && Number.isFinite(own) ? own : Number.isFinite(menuPrice) ? menuPrice : null;
    if (price === null) continue;
    lines.push(pricedLineFrom(menu, i.menuItemId, price, qty, rates));
  }
  const t = applyDiscount(computeTotals(lines, isPickup), discount);
  return { subtotal: t.subtotal, tax: t.tax, containerCharge: t.containerCharge, discountAmount: t.discount, total: t.total };
}
