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
  type OrderAction,
} from './orderActionsCore';

/** The waiting actions, oldest first: what the screens apply to what they read. */
export function queuedActions(): OrderAction[] {
  // An action on an order placed meanwhile applies to the real order's row and card until it is sent.
  return queuedPayloads<OrderAction>('action').map((a) => {
    if (a.op === 'completeInvoice') return a;
    const req = pendingRequestId(a.orderId);
    const real = req ? placedOrderId(req) : null;
    return real ? { ...a, orderId: real } : a;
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

/** Remembers row titles for labels (Orders list, Takeaway tab). */
export function noteRowsForActions(rows: { orderId: string; orderType: string; tableNumber?: string; invoiceNumber?: string; pendingSync?: { ref: string } }[]): void {
  for (const r of rows) {
    titles.set(r.orderId, r.pendingSync ? r.pendingSync.ref : r.tableNumber ? `Table ${r.tableNumber}` : r.invoiceNumber ? `invoice ${r.invoiceNumber}` : 'order');
  }
}

function titleOf(orderId: string): string {
  const t = titles.get(orderId);
  if (t) return t;
  const req = pendingRequestId(orderId);
  return req ? queueRef(req) : 'order';
}

/** Offline, the order not in the database yet, or something waiting ahead of it: the action is queued. */
function mustQueue(orderId: string | null): boolean {
  return (orderId !== null && pendingRequestId(orderId) !== null) || offline.monitor.isOffline() || queueHasWork();
}

function queueAction(action: OrderAction, label: string): void {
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
  }
  return { value: null, event: {} };
}

registerOrderRunner('action', sendAction);
