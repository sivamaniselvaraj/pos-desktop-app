import { randomUUID } from 'crypto';
import { db, type NewOrderLine } from './data';
import { FinalOrderError, queuedKotOrder, registerOrderRunner, submitOrder, type QueueRunResult } from './sync/orderQueue';
import type { FoodOrder, OrderItem } from '../shared/types';
import { noteLastNumbers } from './sync/offlineNumbers';
import type { QueueJob } from './sync/orderQueueCore';
import { getCachedMenuItems } from './menuCache';
import { config } from './config';
import { setOrderDiscount } from './ordersListManager';
import { applyDiscount, computeTotals, type PricedLine } from '../shared/orderTotals';
import { cleanItemNote } from '../shared/itemNote';
import type { PlaceOrderPayload, PlaceOrderResult, TaxRates } from '../shared/types';
import {
  DINE_IN_ORDER_TYPE,
}from '../shared/types';

/**
 * orderEntryManager.ts
 * ---------------------------------------------------------------------------
 * Backs the New Order page. Dine-in orders go through the same path the
 * Android app uses; pickup orders have their own (see db.orderEntry).
 * Prices, container percentages and the GST rate are all re-read here, and
 * the totals recomputed, so nothing the renderer displays is trusted.
 * Orders go through the order queue (orderQueue.ts, docs/ORDER_QUEUE.md):
 * saved on this computer first, then sent one at a time with a request id.
 * ---------------------------------------------------------------------------
 */

export function getTaxRate(): Promise<TaxRates> {
  return db.orderEntry.getTaxRates();
}

/** What is saved in the queue for one New order request (docs/ORDER_QUEUE.md). */
interface PosOrderRequest {
  orderType: 'dine_in' | 'pickup' | 'takeaway';
  tableId: string | null;
  items: { menuItemId: string; quantity: number; note?: string | null }[];
  customerName: string | null;
  customerPhone: string | null;
  notes: string | null;
  discount?: PlaceOrderPayload['discount'];
  /** The estimate shown on screen; the database recalculates tax and total when it saves the order. */
  totals: { subtotal: number; tax: number; containerCharge: number; total: number };
  discountedTotal?: number;
  discountAmount?: number;
  /** For a KOT printed while the order waits (display only). */
  tableNumber?: string;
  tableFloor?: string;
  placedBy?: string;
}

/** How long New order waits for the database before it says "saved, sending" and lets the cashier go on. */
export const POS_WAIT_MS = 12_000;

/**
 * New order's Place order. Checks the cart against this computer's menu, then
 * hands the request to the order queue, which saves it first and sends it with
 * the request id (idempotent: the same id never makes two orders). Answers
 * with the placed order, or, when the database has not answered within
 * POS_WAIT_MS, with `queued` (the order keeps going in the background and the
 * screen is told when it is placed).
 */
export async function placeOrder(payload: PlaceOrderPayload): Promise<PlaceOrderResult> {
  if (!config.outletId) throw new Error('OUTLET_ID is not configured for this machine.');
  if (!payload.items?.length) throw new Error('Add at least one item to the order.');
  const isDineIn = payload.orderType === DINE_IN_ORDER_TYPE;
  if (isDineIn && !payload.tableId) throw new Error('Select a table for a dine-in order.');
  const requestId = cleanRequestId(payload.clientRequestId);

  const menu = new Map<string, Record<string, unknown>>();
  for (const it of getCachedMenuItems().items) menu.set(String(it.id), it);

  const rates = await getTaxRate();
  const lines: PricedLine[] = [];
  const newLines: NewOrderLine[] = [];
  for (const l of payload.items) {
    const m = menu.get(l.menuItemId);
    if (!m) throw new Error('An item in the cart is no longer on the menu. Refresh the menu and try again.');
    if (m.is_active === false || m.is_available === false) {
      throw new Error(`"${String(m.name)}" is not available right now.`);
    }
    const qty = Math.floor(Number(l.quantity));
    if (!Number.isFinite(qty) || qty < 1 || qty > 99) throw new Error(`Invalid quantity for "${String(m.name)}".`);
    const unit = Number(m.price);
    // The item's own tax replaces the category rate; older items without one fall back to it.
    const itemRate =
      m.tax_rate_percent !== null && m.tax_rate_percent !== undefined && Number.isFinite(Number(m.tax_rate_percent))
        ? { name: String(m.tax_name ?? 'GST'), ratePercent: Number(m.tax_rate_percent) }
        : null;
    const rate = itemRate ?? (m.category_id ? rates.byCategory[String(m.category_id)] : undefined) ?? rates.defaultRate;
    lines.push({
      priceIncludesTax: itemRate !== null && m.price_includes_tax === true,
      unitPrice: unit,
      quantity: qty,
      containerPercent: Number(m.container_charge ?? 0) || 0,
      taxName: rate.name,
      taxPercent: rate.ratePercent,
    });
    newLines.push({
      menuItemId: l.menuItemId,
      unitPrice: unit,
      totalPrice: Math.round(unit * qty * 100) / 100,
      quantity: qty,
      note: cleanItemNote(l.note),
    });
  }

  // Estimate only: the database recalculates tax and total when it saves the order.
  const totals = computeTotals(lines, !isDineIn);
  const wanted = payload.discount;
  const hasDiscount = Boolean(wanted && ['percent', 'amount', 'complimentary'].includes(wanted.mode));
  const d = hasDiscount && wanted ? applyDiscount(totals, { mode: wanted.mode, value: wanted.value }) : null;

  const req: PosOrderRequest = {
    orderType: isDineIn ? 'dine_in' : 'takeaway',
    tableId: isDineIn ? (payload.tableId as string) : null,
    items: newLines,
    customerName: payload.customerName?.trim() || null,
    customerPhone: payload.customerPhone?.trim() || null,
    notes: payload.notes?.trim() || null,
    ...(hasDiscount && wanted ? { discount: wanted } : {}),
    totals: {
      subtotal: totals.subtotal,
      tax: totals.tax,
      containerCharge: totals.containerCharge,
      total: totals.total,
    },
    ...(d ? { discountedTotal: d.total, discountAmount: d.discount } : {}),
    ...(isDineIn && payload.tableNumber ? { tableNumber: String(payload.tableNumber).slice(0, 20) } : {}),
    ...(isDineIn && payload.tableFloor ? { tableFloor: String(payload.tableFloor).slice(0, 40) } : {}),
    ...(payload.placedBy ? { placedBy: String(payload.placedBy).slice(0, 60) } : {}),
  };

  if (isDineIn) {
    const tableStatus = await db.tables.getStatusById(payload.tableId as string);
    if (tableStatus === 'reserved' || tableStatus === 'cleaning') {
      throw new Error(`This table is ${tableStatus}. Change its status on the Tables page first.`);
    }
  }

  const itemCount = newLines.reduce((n, l) => n + l.quantity, 0);
    const label = `${payload.label?.trim().slice(0, 40) || (isDineIn ? 'Dine-in' : 'Pickup')} · ${itemCount} item${itemCount === 1 ? '' : 's'}`;
  
    const r = await submitOrder<PosOrderRequest>(
      { id: requestId, kind: 'pos', label, payload: req, outletId: config.outletId },
      POS_WAIT_MS,
    );
    if (r.done) return r.result.value as PlaceOrderResult;
    return { orderId: '', total: d ? d.total : totals.total, requestId, queued: r.job };
}

/** The request id from the screen, or a new one for a caller that sends none (each call is then its own order). */
function cleanRequestId(id: string | undefined): string {
  const v = (id ?? '').trim();
  if (v && /^[A-Za-z0-9_-]{8,64}$/.test(v)) return v;
  if (v) throw new Error('Invalid request id.');
  return `pos-${randomUUID()}`;
}

/** Discounts already applied by a request in this run, so a resend after a time-out does not log it twice. */
const discountDone = new Set<string>();

/** Sends one queued New order request. Safe to call again for the same request (see place_order_once). */
async function sendPosOrder(job: QueueJob<unknown>): Promise<QueueRunResult> {
  const req = job.payload as PosOrderRequest;
  if (!config.outletId || job.outletId !== config.outletId) {
    throw new FinalOrderError('This order was saved for another outlet setup on this computer. Dismiss it.');
  }
  if (req.orderType === DINE_IN_ORDER_TYPE) {
    const tableStatus = await db.tables.getStatusById(req.tableId as string);
    if (tableStatus === 'reserved' || tableStatus === 'cleaning') {
      throw new FinalOrderError(`This table is ${tableStatus}. Change its status on the Tables page first.`);
    }
  }

  const placed = await db.orderEntry.placeOrderOnce({
    outletId: config.outletId,
    orderType: req.orderType,
    tableId: req.tableId,
    items: req.items,
    clientRequestId: job.id,
    customerName: req.customerName,
    customerPhone: req.customerPhone,
    notes: req.notes,
    kotPrinted: job.kotPrinted === true,
    offlineOrderRef: job.offlineOrderRef,
    offlineInvoiceRef: job.offlineInvoiceRef,
  });
  noteLastNumbers(placed); // the last known numbers, for temporary ones while offline

  let result: PlaceOrderResult = {
    orderId: placed.orderId,
    orderNumber: placed.orderNumber,
    invoiceNumber: placed.invoiceNumber,
    total: req.totals.total,
    requestId: job.id,
  };

    // A discount chosen while placing the order is applied to this order right after it is saved.
    // The database checks the permission, the allowed percentages and the reason.
  const wanted = req.discount;
  if (wanted && !discountDone.has(job.id)) {
      try {
      await setOrderDiscount({ orderIds: [placed.orderId], mode: wanted.mode, value: wanted.value, reason: wanted.reason });
      discountDone.add(job.id);
      result = { ...result, total: req.discountedTotal ?? req.totals.total, discountAmount: req.discountAmount };
      } catch (err) {
      result = { ...result, discountError: err instanceof Error ? err.message : 'The discount could not be applied.' };
      }
  } else if (wanted) {
    result = { ...result, total: req.discountedTotal ?? req.totals.total, discountAmount: req.discountAmount };
  }
  return {
    value: result,
    event: {
      kotPrinted: job.kotPrinted === true,
      offlineOrderRef: job.offlineOrderRef,
      offlineInvoiceRef: job.offlineInvoiceRef,
      orderId: result.orderId,
      orderNumber: result.orderNumber,
      invoiceNumber: result.invoiceNumber,
      total: result.total,
      discountAmount: result.discountAmount,
      discountError: result.discountError,
    },
  };
}

/** The KOT of a New order request still in the queue (docs/ORDER_QUEUE.md): names from the menu cache. */
function posKot(job: QueueJob<unknown>): FoodOrder {
  const req = job.payload as PosOrderRequest;
  return queuedKotOrder(job, {
    orderType: req.orderType,
    tableNumber: req.tableNumber,
    tableFloor: req.tableFloor,
    items: req.items,
    notes: req.notes,
    customerName: req.customerName,
    placedBy: req.placedBy,
  });
}

registerOrderRunner('pos', sendPosOrder, posKot, (job) => {
  const req = job.payload as PosOrderRequest;
  return { orderType: req.orderType, tableId: req.tableId };
});
