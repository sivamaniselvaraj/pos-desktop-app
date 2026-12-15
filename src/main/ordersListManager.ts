import { db, offline } from './data';
import { listPendingOrders } from './sync/orderQueue';
import { recentFor } from './sync/recentOrders';
import { withRecentInvoiceView, withRecentRows } from './sync/recentOrdersCore';
import { isPendingId, withPendingInvoiceView, withPendingRows } from './sync/pendingOrdersCore';

import { classifyOrderError } from './sync/orderQueueCore';
import { completeInvoiceOrQueue, completeOrderOrQueue, mustQueue, noteRowsForActions, queuedActions } from './sync/orderActions';
import { reprintCardHere, reprintOrderHere } from './sync/offlineBills';
import { findCardFor } from './sync/offlineBillsCore';
import { listTables } from './dashboard/dashboardManager';
import { withActionsOnRows } from './sync/orderActionsCore';
import { withEditsOnRows, withEditsOnView } from './sync/offlineEditsCore';
import {
  cancelInvoiceOrQueue,
  cancelOrderOrQueue,
  deleteItemOrQueue,
  discountOrQueue,
  editedOrders,
  editItemOrQueue,
  noteViewForEdits,
  registerViewLoader,
} from './sync/offlineEdits';

/** The read failed because the database cannot be reached (not a refusal). */
function isConnectionError(err: unknown): boolean {
  return offline.workingOffline() || classifyOrderError(err) === 'retry';
}
import { config } from './config';
import { orderManager } from './orderManager';
import { recordBillPrinted } from './orderManager';
import { printQueue } from './printers/printQueueManager';
import { getCachedMenuItems } from './menuCache';
import { mergeTaxBreakdowns, sumBillTotals } from '../shared/orderTotals';
import {
  type OrderListFilter,
  type OrderListPage,
  type OrderDetailItem,
  type OrderActivityLogEntry,
  type EditOrderItemPayload,
  type EditorApproval,
  type SetOrderDiscountPayload,
  type DiscountOptions,
  type DiscountSettings,
  type DiscountPreset,
  type OrderDiscountInfo,
  type ActiveTakeawayList,
  DINE_IN_ORDER_TYPE,
  InvoiceOrderView,
} from '../shared/types';
import { OFFLINE_PREFIX } from './sync/offlineNumbersCore';
import { menuById } from './orderPricing';

/**
 * ordersListManager.ts
 * ---------------------------------------------------------------------------
 * Backs the Orders List page: paginated/filtered listing, per-item view/edit
 * with a full audit trail, order cancel (mandatory reason, manager/owner/
 * admin only) and complete, and manual reprint with session-only duplicate
 * detection.
 *
 * All reads/writes go through db.orderAdmin / db.orders (src/main/data),
 * which enforce who may do what. Mutations raise for an unauthorized caller
 * rather than silently no-op'ing, since that's a mutation, not a read.
 * ---------------------------------------------------------------------------
 */
/** The outlet's kitchen steps, for the Orders list's Kitchen pill. */
export async function getOrderKotSetup() {
  return db.orderAdmin.listKotSetup();
}
export async function listOrders(filter: OrderListFilter): Promise<OrderListPage> {
  const outletId = requireOutletId();
  let page: OrderListPage;
  let notSavedOffline = false;
  try {
    page = await db.orderAdmin.listOrders(outletId, filter);
  } catch (err) {
    // Offline (or just gone offline) with no saved copy of this page: still show the queued orders.
    if (!isConnectionError(err) || (await listPendingOrders({ includeCancelled: true })).length === 0) throw err;
    page = { rows: [], totalRows: 0 };
    notSavedOffline = true;
  }
  // Orders placed just before the connection dropped, which an older copy lacks (docs/ORDER_QUEUE.md).
  page = withRecentRows(page, recentFor('orderAdmin', 'listOrders', [outletId, filter]), filter);
  // Orders completed offline and not sent yet show as completed (docs/ORDER_QUEUE.md "Order actions offline").
  const actions = queuedActions();
  // ...and edits, removes, discounts and cancels made offline show on them too (docs/OFFLINE_EDITS.md).
  const out = withEditsOnRows(
    withActionsOnRows(withPendingRows(page, await listPendingOrders({ includeCancelled: true }), filter), actions, filter),
    await editedOrders(),
    filter,
  );
  noteRowsForActions(out.rows);
  return notSavedOffline ? { ...out, notSavedOffline } : out;
}

/**
 * Menu item id -> name from the in-memory menu cache, so opening an order's
 * details does not wait on a database read for names it already has. Items
 * not in the cache (another outlet's menu, a cache that has not loaded yet)
 * are still read from the database.
 */
function cachedMenuNames(): Map<string, string> {
  const names = new Map<string, string>();
  for (const row of getCachedMenuItems().items) {
    const id = row.id != null ? String(row.id) : '';
    const name = typeof row.name === 'string' ? row.name : '';
    if (id && name) names.set(id, name);
  }
  return names;
}

type InvoiceOrders = Awaited<ReturnType<typeof db.orderAdmin.listInvoiceOrders>>;

async function itemsForOrders(orders: InvoiceOrders): Promise<OrderDetailItem[]> {
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const records = await db.orderAdmin.listItemsForOrders(
    orders.map((o) => o.id),
    cachedMenuNames(),
  );
  return records.map((r) => ({ ...r, orderNumber: orderById.get(r.orderId)?.orderNumber ?? 0 }));
}

// Best effort: the details screen still opens if the discount lookup fails.
function discountsForOrders(orders: InvoiceOrders): Promise<OrderDiscountInfo[]> {
  return db.orderAdmin.getOrderDiscounts(orders.map((o) => o.id)).catch(() => []);
}

async function logForOrders(orders: { id: string; orderNumber: number }[]): Promise<OrderActivityLogEntry[]> {
  const perOrder = await Promise.all(
    orders.map(async (o) =>
      (await db.orderAdmin.getOrderActivityLog(o.id)).map((r) => ({ ...r, orderNumber: o.orderNumber })),
    ),
  );
  return perOrder.flat();
}

/**
 * Orders List's invoice-grouped row detail — list_orders returns one row per
 * invoice_number rather than one row per order/round, so opening a row needs
 * every order sharing that invoice back (completed or cancelled included), not
 * just the table's current live batch.
 */
export async function getInvoiceOrderDetail(
  invoiceNumber: string,
): Promise<{ 
  orders: { id: string; orderNumber: number; status: string }[]; 
  items: OrderDetailItem[];
  discounts: OrderDiscountInfo[];
}> {
  const view = await invoiceViewWithQueued(invoiceNumber);
  return {
    orders: view.orders.map((o) => ({ id: o.id, orderNumber: o.orderNumber, status: o.status ?? 'open' })),
    items: view.items,
    discounts: view.discounts ?? [],
  };
}

/**
 * The order detail (View / edit) modal in one call: the invoice's orders are
 * read once, then items and discounts side by side. Two database round trips
 * in a row; item names come from the menu cache when it has them. The
 * activity log is not read here (2026-11-27): the modal asks for it with
 * getOrdersActivityLog only when the user taps "View activity"
 * (docs/ORDER_DETAIL_MODAL.md).
 */
export async function getInvoiceOrderView(invoiceNumber: string): Promise<InvoiceOrderView> {
  return invoiceViewWithQueued(invoiceNumber);
}

const PLACED_NOT_SAVED_NOTICE =
  'No internet connection: this bill was not saved on this computer, so only the orders placed here just before the connection dropped are shown. The rest show when the connection is back.';

async function syncedInvoiceView(invoiceNumber: string): Promise<InvoiceOrderView> {
  let orders: InvoiceOrders;
  try {
    orders = await db.orderAdmin.listInvoiceOrders(invoiceNumber);
  } catch (err) {
    // Offline, this bill never saved here, but orders on it were placed here just before (docs/ORDER_QUEUE.md).
    const placed = isConnectionError(err) ? recentFor('orderAdmin', 'listInvoiceOrders', [invoiceNumber]) : [];
    if (!placed.some((r) => r.invoiceNumber === invoiceNumber)) throw err;
    return withRecentInvoiceView(null, placed, invoiceNumber, menuUnitPrice, PLACED_NOT_SAVED_NOTICE);
  }
  const placed = recentFor('orderAdmin', 'listInvoiceOrders', [invoiceNumber]);
  if (orders.length === 0) return withRecentInvoiceView({ orders, items: [], discounts: [] }, placed, invoiceNumber, menuUnitPrice);
  const [items, discounts] = await Promise.all([itemsForOrders(orders), discountsForOrders(orders)]);
  return withRecentInvoiceView({ orders, items, discounts }, placed, invoiceNumber, menuUnitPrice);
}

/** A dish's price on this computer's menu, or null. */
function menuUnitPrice(id: string): number | null {
  const m = menuById().get(String(id));
  const price = m ? Number(m.price) : NaN;
  return Number.isFinite(price) ? price : null;
}

const SYNCED_NOT_SAVED_NOTICE =
  'No internet connection: the orders of this bill that are already synced were not saved on this computer, so only the orders not synced yet are shown. The rest show when the connection is back.';

/**
 * The bill's rounds from the database (or this computer's copy) plus its
 * orders still in the queue (docs/ORDER_DETAIL_MODAL.md "Orders not synced",
 * 2026-12-07). A temporary bill ("off-...") is not in the database, so only
 * the queue is read for it. If the database part cannot be read for want of
 * a connection and the bill has queued orders, those are shown with a notice
 * instead of an error.
 */
async function invoiceViewWithQueued(invoiceNumber: string): Promise<InvoiceOrderView> {
  const raw = await invoiceViewWithQueuedOrders(invoiceNumber);
  // Edits, removes, discounts and cancels made offline, and bills printed offline, show at once (docs/OFFLINE_EDITS.md).
  const view = withEditsOnView(raw, await editedOrders(), queuedActions(), invoiceNumber);
  noteViewForEdits(invoiceNumber, view);
  return view;
}

// Lets an edit made without opening the order first (a row's Cancel) read the bill it belongs to.
registerViewLoader((invoiceNumber) => invoiceViewWithQueued(invoiceNumber));

async function invoiceViewWithQueuedOrders(invoiceNumber: string): Promise<InvoiceOrderView> {
  const pending = (await listPendingOrders({ includeCancelled: true })).filter((p) => p.invoiceRef === invoiceNumber);
  if (pending.length === 0) return syncedInvoiceView(invoiceNumber);
  let synced: InvoiceOrderView | null = null;
  let notice: string | undefined;
  if (!invoiceNumber.startsWith(OFFLINE_PREFIX)) {
    try {
      synced = await syncedInvoiceView(invoiceNumber);
    } catch (err) {
      if (!isConnectionError(err)) throw err;
      notice = SYNCED_NOT_SAVED_NOTICE;
    }
  }
  const menu = menuById();
  return withPendingInvoiceView(
    synced,
    pending,
    invoiceNumber,
    (id) => {
      const m = menu.get(String(id));
      const price = m ? Number(m.price) : NaN;
      return Number.isFinite(price) ? price : null;
    },
    notice,
  );
}

/**
 * The activity log of the rounds the modal already has (ids and numbers from
 * getInvoiceOrderView), read on demand: one call per round, all at once, so one
 * database round trip. Access is checked by the database function per order.
 */
export async function getOrdersActivityLog(orders: unknown): Promise<OrderActivityLogEntry[]> {
  if (!Array.isArray(orders) || orders.length > 50) throw new Error('Invalid orders');
  const list = orders.map((o) => {
    const r = (o ?? {}) as { id?: unknown; orderNumber?: unknown };
    if (typeof r.id !== 'string' || !r.id) throw new Error('Invalid orders');
    return { id: r.id, orderNumber: Number(r.orderNumber) || 0 };
  });
  // Orders still in the queue have no log in the database yet.
  return logForOrders(list.filter((o) => !isPendingId(o.id)));
}

/**
 * This machine's outlet (OUTLET_ID in .env.local), passed explicitly to the
 * edit/delete/cancel RPCs and list_orders(). The RPCs still re-check that the
 * signed-in user is a manager/owner/admin of that same outlet.
 */
function requireOutletId(): string {
  if (!config.outletId) {
    throw new Error('OUTLET_ID is not configured for this machine — set it in .env.local.');
  }
  return config.outletId;
}

const NOT_EDITABLE_MESSAGE =
  'Not authorized, item not found, or the order is not editable in its current status.';

// Edit, remove, cancel and discounts work offline, and on orders still in the queue: made here and sent in turn
// (docs/OFFLINE_EDITS.md). Online with an empty queue they go straight to the database as before.
export async function editOrderItem(payload: EditOrderItemPayload): Promise<void> {
  const outletId = requireOutletId();
  return editItemOrQueue(payload, async () => {
  // Fast-fail with a clear message before attempting the write; the write
  // re-checks everything itself.
  if (!(await db.orderAdmin.isItemEditable(payload.orderItemId))) throw new Error(NOT_EDITABLE_MESSAGE);
  await db.orderAdmin.editItem({
    outletId,
    orderItemId: payload.orderItemId,
    quantity: payload.quantity,
    reason: payload.reason,
    approval: payload.approval,
    });
  });
}

export async function deleteOrderItem(
  orderItemId: string,
  reason: string,
  approval: EditorApproval,
): Promise<void> {
  const outletId = requireOutletId();
  return deleteItemOrQueue(orderItemId, reason, approval, async () => {
  if (!(await db.orderAdmin.isItemEditable(orderItemId))) throw new Error(NOT_EDITABLE_MESSAGE);
  await db.orderAdmin.deleteItem({ outletId, orderItemId, reason, approval });
  });
}

export async function cancelOrderWithReason(
  orderId: string,
  reason: string,
  approval: EditorApproval,
): Promise<void> {
  const outletId = requireOutletId();
  return cancelOrderOrQueue(orderId, reason, approval, () => db.orderAdmin.cancelOrder({ outletId, orderId, reason, approval }));
}

export function getDiscountSettings(): Promise<DiscountSettings> {
  return db.orderAdmin.getDiscountSettings();
}

export async function saveDiscountPresets(presets: DiscountPreset[]): Promise<void> {
  if (!Array.isArray(presets) || presets.length < 1 || presets.length > 10) {
    throw new Error('Keep between 1 and 10 discount percentages.');
  }
  const seen = new Set<number>();
  for (const p of presets) {
    const v = Number(p.percent);
    if (!Number.isFinite(v) || v <= 0 || v >= 100) throw new Error('A discount must be above 0 and below 100.');
    if (Math.round(v * 100) !== v * 100 && Math.abs(Math.round(v * 100) - v * 100) > 1e-9) {
      throw new Error('A discount can have at most two decimals.');
    }
    if (seen.has(v)) throw new Error(`${v}% is listed twice.`);
    seen.add(v);
  }
  if (!presets.some((p) => p.isActive)) throw new Error('At least one discount must stay active.');
  await db.orderAdmin.saveDiscountPresets(presets.map((p) => ({ percent: Number(p.percent), isActive: p.isActive === true })));
}

export function getDiscountOptions(): Promise<DiscountOptions> {
  return db.orderAdmin.getDiscountOptions();
}

/** Discount or complimentary on one order or all rounds of a table. The database checks the permission and the rules. */
/** `opts.justPlaced`: New order's discount on the order its queue send has just placed (offlineEdits.directOrHere). */
export async function setOrderDiscount(p: SetOrderDiscountPayload, opts: { justPlaced?: boolean } = {}): Promise<void> {
  const ids = Array.isArray(p.orderIds) ? [...new Set(p.orderIds.filter((x) => typeof x === 'string' && x))] : [];
  if (ids.length === 0 || ids.length > 50) throw new Error('Choose an order.');
  if (!['percent', 'amount', 'complimentary', 'none'].includes(p.mode)) throw new Error('Choose a discount type.');
  let value: number | null = null;
  if (p.mode === 'percent' || p.mode === 'amount') {
    value = Number(p.value);
    if (!Number.isFinite(value) || value <= 0) throw new Error('Enter a discount greater than 0.');
    if (p.mode === 'percent' && value >= 100) throw new Error('Choose one of the allowed discounts.');
    if (p.mode === 'amount' && ids.length > 1) throw new Error('A fixed amount can only be given on one order. Use a percentage for several orders.');
    value = Math.round(value * 100) / 100;
  }
  const reason = p.reason?.trim() ?? '';
  if (p.mode !== 'none' && (reason.length < 1 || reason.length > 200)) throw new Error('Enter a reason (up to 200 characters).');
  const discountReason = p.mode === 'none' ? null : reason;
  return discountOrQueue(
    { orderIds: ids, mode: p.mode, value, reason: discountReason },
    () => db.orderAdmin.setOrderDiscount({ orderIds: ids, mode: p.mode, value, reason: discountReason }),
    opts,
  );
}

/** "Cancel all" for a dine-in invoice: every not-yet-cancelled round, one editor approval. */
export async function cancelInvoiceWithReason(
  invoiceNumber: string,
  reason: string,
  approval: EditorApproval,
): Promise<void> {
  const outletId = requireOutletId();
  return cancelInvoiceOrQueue(invoiceNumber, reason, approval, () => db.orderAdmin.cancelInvoice({ outletId, invoiceNumber, reason, approval }));
}

// Complete works offline: saved and sent in turn (docs/ORDER_QUEUE.md "Order actions offline").
export function completeInvoice(invoiceNumber: string, movedBy: string): Promise<number> {
  if (!invoiceNumber?.trim()) throw new Error('An invoice number is required.');
  return completeInvoiceOrQueue(invoiceNumber.trim(), movedBy);
}

export function completeOrder(orderId: string, movedBy: string): Promise<void> {
  if (!orderId) throw new Error('Choose the order to complete.');
  return completeOrderOrQueue(orderId, movedBy);
}

/**
 * Reprint the bill for an order from the Orders List page. If the order's
 * bill has printed before (orders.is_printed), it prints with a
 * "DUPLICATE BILL" heading; otherwise this is the first print, which prints
 * normally and sets is_printed / printed_at.
 *
 * Routed through the SAME shared printQueue as the HTTP /api/print-order
 * endpoint (see printQueue.ts) — a manual reprint from this page and an
 * incoming Android order must never write to the printer at the same time,
 * regardless of which one arrived first.
 */
export async function reprintOrder(invoiceNumber: string): Promise<void> {
    // Offline, a queued order, or the queue busy: printed from this computer's copy (docs/OFFLINE_BILLS.md).
    if (mustQueue(invoiceNumber)) return reprintOrderHere(invoiceNumber);
  await printQueue.enqueue(async () => {
    //const order = await db.orders.fetchOrderById(orderId, config.outletId);
    orderManager.handleSettleByNumbers(invoiceNumber, config.outletId);
  });
}
/**
 * Table Dashboard's "duplicate bill" reprint for a settled-awaiting-payment
 * table card. Unlike reprintOrder above (single order), this reprints the
 * WHOLE table batch merged together — the same grouping handleSettle used
 * when it originally printed the bill — so a reprint after multiple rounds
 * were settled together still shows every order# and every item, not just
 * whichever single order id the card happened to carry.
 */
// export async function reprintTableBill(invoiceNumber: string): Promise<void> {
//   // Offline, a queued order, or the queue busy: the tile's bill printed from this computer's copy (docs/OFFLINE_BILLS.md).
//   if (mustQueue(invoiceNumber)) {
//     const card = findCardFor(await listTables(), invoiceNumber);
//     return card ? reprintCardHere(card) : reprintOrderHere(invoiceNumber);
//   }
//   await printQueue.enqueue(async () => {
//     const order = await db.orders.fetchOrdersByInvoiceNumbers(invoiceNumber);
//     if (!order) throw new Error(`Order ${invoiceNumber} not found.`);

//     const group = await db.orders.fetchTableBatchOrders(orderId);
//     const groupIds = group.orderIds.length > 0 ? group.orderIds : [orderId];
//     const isGrouped = groupIds.length > 1;

//     if (!isGrouped) {
//       const items = await db.orders.fetchAggregatedItems(orderId);
//       await printOrder({ ...order, items }, order.isPrinted === true);
//       await recordBillPrinted([order.id]);
//       return;
//     }

//     const items = await db.orders.fetchAggregatedItemsForOrders(groupIds);
//     const groupOrders = (await Promise.all(groupIds.map((id) => db.orders.fetchOrderById(id)))).filter(
//       (o): o is FoodOrder => o != null,
//     );
//     const summed = groupOrders.reduce(
//       (acc, o) => ({
//         subtotal: acc.subtotal + o.subtotal,
//         tax: acc.tax + o.tax,
//         total: acc.total + o.total,
//         discount: acc.discount + (o.discount ?? 0),
//         containerCharge: acc.containerCharge + (o.containerCharge ?? 0),
//       }),
//       { subtotal: 0, tax: 0, total: 0, discount: 0, containerCharge: 0 },
//     );
//     const billOrder: FoodOrder = {
//       ...order,
//       items,
//       subtotal: summed.subtotal,
//       tax: summed.tax,
//       taxBreakdown: mergeTaxBreakdowns(groupOrders.map((o) => o.taxBreakdown)),
//       total: summed.total,
//       discount: summed.discount || undefined,
//       isComplimentary: groupOrders.every((o) => o.isComplimentary === true),
//       containerCharge: summed.containerCharge || undefined,
//       orderNumbers: group.orderNumbers.length > 0 ? group.orderNumbers : [order.orderNumber],
//     };
//     // Duplicate once every round on the bill has printed before; a round that
//     // never printed makes this the first bill that includes it.
//     await printOrder(billOrder, groupOrders.every((o) => o.isPrinted === true));
//     await recordBillPrinted(groupOrders.map((o) => o.id));
//   });
// }