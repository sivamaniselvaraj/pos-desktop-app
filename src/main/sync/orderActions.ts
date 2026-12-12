/**
 * orderActions.ts
 * ---------------------------------------------------------------------------
 * Order actions offline (docs/ORDER_QUEUE.md "Order actions offline"): a KOT
 * move (whole card or some dishes) and Complete (an order or an invoice) work
 * without the database. When this computer is offline, when the order is
 * itself still in the queue, or when earlier requests are still waiting, the
 * action is saved in the order queue (kind 'action') behind them and sent in
 * turn; the screens show it at once (orderActionsCore.ts). Online with an
 * empty queue it goes straight to the database, as before.
 * ---------------------------------------------------------------------------
 */
import { randomUUID } from 'crypto';
import { db, offline } from '../data';
import { config } from '../config';
import type { KotBoard } from '../../shared/types';
import {
  enqueue,
  FinalOrderError,
  listPendingOrders,
  placedInvoiceNumber,
  placedOrderId,
  queuedPayloads,
  queuedState,
  queueHasWork,
  registerOrderRunner,
  type QueueRunResult,
} from './orderQueue';
import { classifyOrderError, queueRef, type QueueJob } from './orderQueueCore';
import {
  actionLabel,
  pendingItemRefs,
  pendingRequestId,
  resolvePendingItems,
  type CancelInvoiceAction,
  type CancelOrderAction,
  type DeleteItemAction,
  type DiscountAction,
  type EditItemAction,
  type OrderAction,
  type PaymentAction,
  type PendingItemRef,
} from './orderActionsCore';
import { OFFLINE_PREFIX } from './offlineNumbersCore';

/** The waiting actions, oldest first: what the screens apply to what they read. */
export function queuedActions(): OrderAction[] {
  // An action on an order placed meanwhile applies to the real order's row and card until it is sent.
  const realId = (id: string) => {
    const req = pendingRequestId(id);
    return (req ? placedOrderId(req) : null) ?? id;
  };
  return queuedPayloads<OrderAction>('action').map((a) => {
    if (a.op === 'completeInvoice') return a;
    if (a.op === 'bill' || a.op === 'payment') {
      // A bill on "off-" numbers: once its orders are placed, the invoice the database gave them.
      let invoiceNumber = a.invoiceNumber;
      if (invoiceNumber?.startsWith(OFFLINE_PREFIX)) {
        for (const id of a.orderIds) {
          const req = pendingRequestId(id);
          const inv = req ? placedInvoiceNumber(req) : null;
          if (inv) {
            invoiceNumber = inv;
            break;
          }
        }
      }
      const orderIds = a.orderIds.map(realId);
      return a.op === 'bill'
        ? { ...a, orderIds, invoiceNumber }
        : { ...a, orderId: realId(a.orderId), orderIds, invoiceNumber };
    }
    if (a.op === 'cancelInvoice' || a.op === 'discount') {
      // Edits (docs/OFFLINE_EDITS.md): the orders may have been placed meanwhile.
      return { ...a, orderIds: a.orderIds.map(realId) };
    }
    const real = realId(a.orderId);
    return real !== a.orderId ? { ...a, orderId: real } : a;
  });
}

// What the screens last showed, for the action's label in the queue list ("Table 4", step names).
const titles = new Map<string, string>();
const stepNames = new Map<string, string>();

/** Remembers the board's cards and steps for labels (kotManager.getKotBoard). */
export function noteBoardForActions(board: KotBoard): void {
  for (const s of board.statuses) stepNames.set(s.id, s.name);
  for (const k of board.kots) {
    titles.set(
      k.orderId,
      k.pendingSync ? k.pendingSync.ref : k.tableNumber ? `Table ${k.tableNumber} #${k.orderNumber}` : `Order #${k.orderNumber}`,
    );
  }
}

// The bill and kind of each order the screens listed, for edits made offline (offlineEdits.ts).
const rowInvoice = new Map<string, string>();
const rowType = new Map<string, string>();

/** The invoice and order type of an order a screen listed (an Orders list row or Takeaway card), when known. */
export function rowInfoOf(orderId: string): { invoiceNumber?: string; orderType?: string } {
  return { invoiceNumber: rowInvoice.get(orderId), orderType: rowType.get(orderId) };
}

/** Remembers row titles for labels (Orders list, Takeaway tab). */
export function noteRowsForActions(rows: { orderId: string; orderType: string; tableNumber?: string; invoiceNumber?: string; pendingSync?: { ref: string } }[]): void {
  for (const r of rows) {
    if (r.invoiceNumber) rowInvoice.set(r.orderId, r.invoiceNumber);
    rowType.set(r.orderId, r.orderType);
    titles.set(r.orderId, r.pendingSync ? r.pendingSync.ref : r.tableNumber ? `Table ${r.tableNumber}` : r.invoiceNumber ? `invoice ${r.invoiceNumber}` : 'order');
  }
}

export function titleOf(orderId: string): string {
  const t = titles.get(orderId);
  if (t) return t;
  const req = pendingRequestId(orderId);
  return req ? queueRef(req) : 'order';
}

/** Offline, the order not in the database yet, or something waiting ahead of it: the action is queued. */
export function mustQueue(orderId: string | null): boolean {
  return (orderId !== null && pendingRequestId(orderId) !== null) || offline.workingOffline() || queueHasWork();
}

export function queueAction(action: OrderAction, label: string): void {
  if (!config.outletId) throw new Error('OUTLET_ID is not configured for this machine.');
  enqueue({ id: `act-${randomUUID()}`, kind: 'action', label, payload: action, outletId: config.outletId });
}

/**
 * Runs the action now, or queues it (mustQueue, or the database could not be
 * reached). A refusal from the database is still an error on screen.
 */
async function runOrQueue(action: OrderAction, label: string, orderId: string | null, direct: () => Promise<void>): Promise<void> {
  if (mustQueue(orderId)) {
    queueAction(action, label);
    return;
  }
  try {
    await direct();
  } catch (err) {
    if (classifyOrderError(err) !== 'retry') throw err;
    queueAction(action, label); // the connection dropped: keep it for later
  }
}

export async function moveKotOrQueue(orderId: string, toStatusId: string, fromStatusId: string, userId: string): Promise<void> {
  const a: OrderAction = { op: 'kotMove', orderId, toStatusId, fromStatusId, userId };
  return runOrQueue(a, actionLabel(a, titleOf(orderId), stepNames.get(toStatusId)), orderId, () =>
    db.kots.move(orderId, toStatusId, fromStatusId, userId),
  );
}

export async function moveKotItemsOrQueue(orderId: string, itemIds: string[], toStatusId: string, fromStatusId: string, userId: string): Promise<void> {
  let pendingItems;
  const req = pendingRequestId(orderId);
  if (req) {
    // Dishes of an order still in the queue: kept by dish and line, to find the real dishes once it is placed.
    const p = (await listPendingOrders()).find((x) => x.requestId === req);
    if (p) pendingItems = pendingItemRefs(orderId, p.items);
  }
  const a: OrderAction = { op: 'kotMoveItems', orderId, itemIds, toStatusId, fromStatusId, userId, ...(pendingItems ? { pendingItems } : {}) };
  return runOrQueue(a, actionLabel(a, titleOf(orderId), stepNames.get(toStatusId)), orderId, () =>
    db.kots.moveItems(orderId, itemIds, toStatusId, fromStatusId, userId),
  );
}

export async function completeOrderOrQueue(orderId: string, userId: string): Promise<void> {
  const a: OrderAction = { op: 'complete', orderId, userId };
  return runOrQueue(a, actionLabel(a, titleOf(orderId)), orderId, () => db.orderAdmin.completeOrder(orderId));
}

/** Answers how many orders were completed (1 when it was queued: the database counts when it is sent). */
export async function completeInvoiceOrQueue(invoiceNumber: string, userId: string): Promise<number> {
  const a: OrderAction = { op: 'completeInvoice', invoiceNumber, userId };
  let n = 1;
  await runOrQueue(a, actionLabel(a, ''), null, async () => {
    n = await db.orderAdmin.completeInvoice(invoiceNumber);
  });
  return n;
}

/** The real order id of an action's order: itself, or the order its queued request made. */
function realOrderId(orderId: string): string {
  const req = pendingRequestId(orderId);
  if (!req) return orderId;
  const id = placedOrderId(req);
  if (id) return id;
  const ref = titleOf(orderId);
  if (queuedState(req)) {
    throw new FinalOrderError(`Its order (${ref}) is not placed yet. Use Sync now once that order is placed.`);
  }
  throw new FinalOrderError(`Its order (${ref}) was not placed, so this was not done.`);
}

/** Sends one queued action. A KOT step that the order has already left is not an error worth stopping for. */
async function sendAction(job: QueueJob<unknown>): Promise<QueueRunResult> {
  const a = job.payload as OrderAction;
  if (!config.outletId || job.outletId !== config.outletId) {
    throw new FinalOrderError('This was saved for another outlet setup on this computer.');
  }
  switch (a.op) {
    case 'kotMove':
      await db.kots.move(realOrderId(a.orderId), a.toStatusId, a.fromStatusId, a.userId);
      break;
    case 'kotMoveItems': {
      const orderId = realOrderId(a.orderId);
      let ids = a.itemIds;
      if (a.pendingItems) {
        const placed = await db.orderAdmin.listItemsForOrders([orderId]);
        ids = resolvePendingItems(a.itemIds, a.pendingItems, placed.filter((p) => !p.isDeleted));
      }
      if (ids.length > 0) await db.kots.moveItems(orderId, ids, a.toStatusId, a.fromStatusId, a.userId);
      break;
    }
    case 'complete':
      await db.orderAdmin.completeOrder(realOrderId(a.orderId));
      break;
    case 'completeInvoice':
      await db.orderAdmin.completeInvoice(a.invoiceNumber);
      break;
    case 'bill':
      // Printed on this computer: the database records it at the time it printed (docs/OFFLINE_BILLS.md).
      await db.orders.recordOfflineBill(a.orderIds.map(realOrderId), a.printedAt, a.complete);
      break;
    case 'payment':
      await sendPayment(a);
      break;
    case 'editItem':
    case 'deleteItem':
    case 'cancelOrder':
    case 'cancelInvoice':
    case 'discount':
      await sendEdit(a);
      break;
  }
  return { value: null, event: {} };
}

/** The real order item for a line of an order that was queued: the line of the placed order, by dish and place. */
async function realItemId(orderItemId: string, ref: PendingItemRef | undefined, orderId: string): Promise<string> {
  if (!pendingRequestId(orderItemId) || !ref) return orderItemId;
  // Removed lines too: an earlier removal in this queue keeps its line, so the others are still found by place.
  const placed = await db.orderAdmin.listItemsForOrders([orderId]);
  const [id] = resolvePendingItems([orderItemId], [ref], placed);
  if (!id) throw new FinalOrderError('The dish was not found on the placed order, so this was not done.');
  return id;
}

/**
 * An edit, remove, cancel or discount made here (docs/OFFLINE_EDITS.md), sent with the editor and PIN hash this
 * computer matched and the time it was made; the database checks both again. An order the database no longer
 * has open (cancelled, completed or paid elsewhere meanwhile: the database's side wins) refuses it, and it
 * shows as Not done with the reason.
 */
async function sendEdit(a: EditItemAction | DeleteItemAction | CancelOrderAction | CancelInvoiceAction | DiscountAction): Promise<void> {
  const outletId = config.outletId;
  switch (a.op) {
    case 'editItem': {
      const orderId = realOrderId(a.orderId);
      const orderItemId = await realItemId(a.orderItemId, a.pendingItem, orderId);
      await db.orderAdmin.editItem({ outletId, orderItemId, quantity: a.quantity, reason: a.reason, approval: a.approval, enteredAt: a.at });
      break;
    }
    case 'deleteItem': {
      const orderId = realOrderId(a.orderId);
      const orderItemId = await realItemId(a.orderItemId, a.pendingItem, orderId);
      await db.orderAdmin.deleteItem({ outletId, orderItemId, reason: a.reason, approval: a.approval, enteredAt: a.at });
      break;
    }
    case 'cancelOrder':
      await db.orderAdmin.cancelOrder({ outletId, orderId: realOrderId(a.orderId), reason: a.reason, approval: a.approval, enteredAt: a.at });
      break;
    case 'cancelInvoice':
      if (a.invoiceNumber && !a.invoiceNumber.startsWith(OFFLINE_PREFIX)) {
        await db.orderAdmin.cancelInvoice({ outletId, invoiceNumber: a.invoiceNumber, reason: a.reason, approval: a.approval, enteredAt: a.at });
        break;
      }
      // A bill of queued orders only ("off-..." numbers): the database has no such invoice, so each of its orders is cancelled.
      for (const id of a.orderIds) {
        try {
          await db.orderAdmin.cancelOrder({ outletId, orderId: realOrderId(id), reason: a.reason, approval: a.approval, enteredAt: a.at });
        } catch (err) {
          if (!/already cancelled/i.test(err instanceof Error ? err.message : String(err))) throw err;
        }
      }
      break;
    case 'discount':
      await db.orderAdmin.setOrderDiscount({ orderIds: a.orderIds.map(realOrderId), mode: a.mode, value: a.value, reason: a.reason, enteredAt: a.at });
      break;
  }
}

/**
 * A payment taken offline. Its bill's orders may have got their invoice only
 * now (temporary "off-" numbers), and the database may even have put them on
 * two invoices (another computer printed the running bill meanwhile): each
 * invoice is paid with the same method. A part payment cannot be split, so
 * that case is refused and shown as Not done.
 */
async function sendPayment(a: PaymentAction): Promise<void> {
  const realInvoice = a.invoiceNumber && !a.invoiceNumber.startsWith(OFFLINE_PREFIX) ? a.invoiceNumber : null;
  const invoices = new Map<string, string>(); // invoice -> one of its orders
  for (const id of a.orderIds) {
    const req = pendingRequestId(id);
    const inv = req ? placedInvoiceNumber(req) : realInvoice;
    const real = realOrderId(id);
    if (inv && !invoices.has(inv)) invoices.set(inv, real);
  }
  if (invoices.size === 0) invoices.set(realInvoice ?? '', realOrderId(a.orderId));
  if (invoices.size > 1 && a.method === 'part-payment') {
    throw new FinalOrderError(
      `The database put this bill on ${invoices.size} invoices (${[...invoices.keys()].join(', ')}), so the part payment cannot be split. Record the payment of each bill on the Dashboard.`,
    );
  }
  for (const [invoice, orderId] of invoices) {
    await db.tables.savePayment({
      invoiceNumber: invoice,
      method: a.method,
      ...(a.method === 'part-payment' ? { cashAmount: a.cashAmount ?? 0, cardAmount: a.cardAmount ?? 0, upiAmount: a.upiAmount ?? 0 } : {}),
      ...(invoice ? { invoiceNumber: invoice } : {}),
      //recordedAt: a.recordedAt,
     // enteredOffline: true,
    });
  }
}

registerOrderRunner('action', sendAction);
