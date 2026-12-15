import { db } from './data';
import { config } from './config';
import { FinalOrderError, queuedKotOrder, registerOrderRunner, submitOrder, type JobDetails, type QueueRunResult } from './sync/orderQueue';
import { noteLastNumbers } from './sync/offlineNumbers';
import { printPlacedTakeawayBill, printQueuedTakeawayBill } from './sync/takeawayBill';
import { billPrintsWithKot } from './sync/takeawayBillCore';
import type { QueueJob, QueueJobKind } from './sync/orderQueueCore';
import { DINE_IN_ORDER_TYPE, type FoodOrder } from '../shared/types';
import type { PlaceOrderPayload } from '../shared/types';

/**
 * orderPlacement.ts
 * ---------------------------------------------------------------------------
 * One way to place an order, for New order on this computer ('pos',
 * orderEntryManager.ts) and for the waiters' phones ('phone',
 * remoteOrderManager.ts). Both build an OrderRequest, and this file saves it
 * in the order queue (docs/ORDER_QUEUE.md), sends it with place_order_once,
 * builds its KOT while it waits offline and tells the screens what it is.
 * Only the steps that really differ stay with each caller:
 *  - before: New order prices and checks the cart against this computer's
 *    menu (and works out the discount); a phone's request is checked by
 *    remoteOrderValidation.ts and priced by the database;
 *  - after: New order applies its discount; a phone order drops the phones'
 *    tables cache, raises the desktop alert and prints its KOT
 *    (OrderSourceHooks.afterPlaced).
 * A takeaway (pickup) order from either source also prints its bill right
 * after its KOT, placed or still waiting (sync/takeawayBill.ts).
 * ---------------------------------------------------------------------------
 */

/** A phone's order: the waiter it is placed for, and the phone that sent it. */
export interface OrderWaiter {
  userId: string;
  deviceName: string;
  deviceId: string;
}

/** What is saved in the queue for one order, from New order or a phone (docs/ORDER_QUEUE.md). */
export interface OrderRequest {
  orderType: 'dine_in' | 'takeaway' | 'pickup';
  tableId: string | null;
  /** unitPrice / totalPrice: New order's estimate only; the database prices every line. */
  items: { menuItemId: string; quantity: number; note?: string | null; unitPrice?: number; totalPrice?: number }[];
  customerName: string | null;
  customerPhone: string | null;
  notes: string | null;
  /** Set for a phone's order: placed as that waiter (outlet from the waiter). Absent: this computer's user and outlet. */
  waiter?: OrderWaiter;
  /** New order only: applied right after the order is saved (the database checks it). */
  discount?: PlaceOrderPayload['discount'];
  /** New order only: the estimate shown on screen (total after its discount, beforeDiscount without); the database recalculates. */
  totals?: { subtotal: number; tax: number; containerCharge: number; total: number; discountAmount: number; beforeDiscount: number };
  /**
   * For the screens and a KOT printed while it waits: not part of the order
   * (the queue leaves it out when it compares a resent request with the saved one).
   */
  display?: { tableNumber?: string; tableFloor?: string; placedBy?: string };
}

export type OrderSource = Extract<QueueJobKind, 'pos' | 'phone'>;

export interface PlacedOrder {
  orderId: string;
  orderNumber?: number;
  invoiceNumber?: string;
  duplicate: boolean;
}

/** What one source does after its order is saved, and what it answers. */
export interface OrderSourceHooks<R> {
  afterPlaced(placed: PlacedOrder, req: OrderRequest, job: QueueJob<unknown>): Promise<{ value: R; event?: QueueRunResult['event'] }>;
  /** Table number and floor when the request does not carry them (a phone's: from the last tables read). */
  tableInfo?(tableId: string): { tableNumber?: string; tableFloor?: string };
  /** A check right before sending (New order: the table must not be reserved or cleaning). */
  beforeSend?(req: OrderRequest): Promise<void>;
}

const hooks = new Map<OrderSource, OrderSourceHooks<unknown>>();


/** Saves the request in the queue and waits up to `waitMs` (see submitOrder). */
export function submitOrderRequest(source: OrderSource, id: string, label: string, req: OrderRequest, waitMs: number) {
  if (!config.outletId) throw new Error('OUTLET_ID is not configured for this machine.');
  return submitOrder<OrderRequest>({ id, kind: source, label, payload: req, outletId: config.outletId }, waitMs);
}

function display(source: OrderSource, req: OrderRequest) {
  const fromSource = req.tableId && !req.display?.tableNumber ? hooks.get(source)?.tableInfo?.(req.tableId) : undefined;
  return {
    tableNumber: req.display?.tableNumber ?? fromSource?.tableNumber,
    tableFloor: req.display?.tableFloor ?? fromSource?.tableFloor,
    placedBy: req.display?.placedBy ?? req.waiter?.deviceName,
  };
}

/** Sends one queued order. Safe to call again for the same request (see place_order_once). */
async function sendOrder(source: OrderSource, job: QueueJob<unknown>): Promise<QueueRunResult> {
  const req = job.payload as OrderRequest;
  if (!config.outletId || job.outletId !== config.outletId) {
    throw new FinalOrderError('This order was saved for another outlet setup on this computer. Dismiss it.');
  }
  const h = hooks.get(source);
  if (!h) throw new FinalOrderError(`No sender for ${source} orders.`);
  await h.beforeSend?.(req);

  const placed = await db.orderEntry.placeOrderOnce({
    outletId: config.outletId,
    orderType: req.orderType,
    tableId: req.orderType === DINE_IN_ORDER_TYPE ? req.tableId : null,
    items: req.items,
    clientRequestId: job.id,
    customerName: req.customerName,
    customerPhone: req.customerPhone,
    notes: req.notes,
    ...(req.waiter ? { waiterId: req.waiter.userId, deviceName: req.waiter.deviceName, deviceId: req.waiter.deviceId } : {}),
    kotPrinted: job.kotPrinted === true,
    offlineOrderRef: job.offlineOrderRef,
    offlineInvoiceRef: job.offlineInvoiceRef,
  });
  noteLastNumbers(placed); // the last known numbers, for temporary ones while offline

  const { value, event } = await h.afterPlaced(placed, req, job);
  // A takeaway order prints its bill with its KOT (KOT first), unless the bill already printed
  // while it waited here (docs/ORDER_QUEUE.md "Takeaway bill with the KOT"). New order's KOT is
  // printed here too so it comes before the bill; a phone's is already queued by its afterPlaced.
  if (billPrintsWithKot(req.orderType)) {
    printPlacedTakeawayBill(placed.orderId, job.id);
  }
  return {
    value,
    event: {
      orderId: placed.orderId,
      orderNumber: placed.orderNumber,
      invoiceNumber: placed.invoiceNumber,
      kotPrinted: job.kotPrinted === true,
      offlineOrderRef: job.offlineOrderRef,
      offlineInvoiceRef: job.offlineInvoiceRef,
      ...event,
    },
  };
}

/** The KOT of an order still in the queue (docs/ORDER_QUEUE.md): names from the menu cache. */
function kotOf(source: OrderSource, job: QueueJob<unknown>): FoodOrder {
  const req = job.payload as OrderRequest;
  const d = display(source, req);
  return queuedKotOrder(job, {
    orderType: req.orderType,
    tableNumber: req.orderType === DINE_IN_ORDER_TYPE ? d.tableNumber : undefined,
    tableFloor: req.orderType === DINE_IN_ORDER_TYPE ? d.tableFloor : undefined,
    items: req.items,
    notes: req.notes,
    customerName: req.customerName,
    placedBy: d.placedBy,
  });
}

/** What the screens show of an order still in the queue (listPendingOrders). Without totals they are estimated. */
function detailsOf(source: OrderSource, job: QueueJob<unknown>): JobDetails {
  const req = job.payload as OrderRequest;
  const dineIn = req.orderType === DINE_IN_ORDER_TYPE;
  const d = display(source, req);
  return {
    orderType: req.orderType,
    tableId: dineIn ? req.tableId : null,
    tableNumber: dineIn ? (d.tableNumber ?? null) : null,
    tableFloor: dineIn ? (d.tableFloor ?? null) : null,
    customerName: req.customerName,
    customerPhone: req.customerPhone,
    notes: req.notes,
    items: req.items.map((i) => ({
      menuItemId: i.menuItemId,
      quantity: Number(i.quantity) || 0,
      note: i.note ?? null,
      ...(typeof i.unitPrice === 'number' && Number.isFinite(i.unitPrice) ? { unitPrice: i.unitPrice } : {}),
    })),
    ...(req.totals ? { totals: req.totals } : {}),
  };
}

/** Each source registers its own steps once; sending, the KOT and the screens' view are the same for both. */
export function registerOrderSource<R>(source: OrderSource, h: OrderSourceHooks<R>): void {
  hooks.set(source, h as OrderSourceHooks<unknown>);
  registerOrderRunner(
    source,
    (job) => sendOrder(source, job),
    (job) => kotOf(source, job),
    (job) => detailsOf(source, job),
    // Offline KOT printed: a takeaway order's bill right after it, from the queue.
    (job) => (billPrintsWithKot((job.payload as OrderRequest).orderType) ? printQueuedTakeawayBill(job.id) : Promise.resolve(null)),
  );
}
