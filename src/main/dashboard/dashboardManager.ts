import { db, offline } from '../data';
import { listPendingOrders } from '../sync/orderQueue';
import { recentFor } from '../sync/recentOrders';
import { withRecentTables, withRecentTakeaway } from '../sync/recentOrdersCore';
import { withPendingTables, withPendingTakeaway } from '../sync/pendingOrdersCore';
import { classifyOrderError } from '../sync/orderQueueCore';
import { mustQueue, noteRowsForActions, queuedActions } from '../sync/orderActions';
import { closedBills, withActionsOnTables, withActionsOnTakeaway } from '../sync/orderActionsCore';
import { keepBillsReady, keepCardBillsReady, savePaymentOrQueue, settleCardHere, settleOrderHere } from '../sync/offlineBills';
import { findCardFor } from '../sync/offlineBillsCore';
import { withEditsOnTables, withEditsOnTakeaway } from '../sync/offlineEditsCore';
import { editedOrders } from '../sync/offlineEdits';
import { config } from '../config';
import { sortByTableNumber } from '../../shared/tableOrder';
import { noteTableCards } from '../sync/offlineNumbers';
import { orderManager } from '../orderManager';
import { printQueue } from '../printers/printQueueManager';
import { type TableCard, type SavePaymentPayload, type ActiveTakeawayList, DINE_IN_ORDER_TYPE, PrintOrderResponse } from '../../shared/types';

/**
 * dashboardManager.ts
 * ---------------------------------------------------------------------------
 * Backs the Dashboard: the Dine-in table cards and their Save / Print bill
 * buttons, and the Takeaway tab. Moved here unchanged on 2026-11-30 from
 * tables/tablesManager.ts (listTables, savePayment) and ordersListManager.ts
 * (listActiveTakeaway, settleTableBill); docs/MODULES.md. Viewing items,
 * editing an order and the duplicate-bill reprint (reprintTableBill) reuse
 * the functions ordersListManager.ts has, because the Orders list uses them too.
 * ---------------------------------------------------------------------------
 */

/**
 * This machine's outlet (OUTLET_ID in .env.local). The database re-checks
 * that the signed-in user belongs to it.
 */
function requireOutletId(): string {
  if (!config.outletId) {
    throw new Error('No outlet is set for this machine. Enter the outlet id on the setup screen.');
  }
  return config.outletId;
}

export async function listTables(): Promise<TableCard[]> {
  // Orders placed just before the connection dropped, which an older copy lacks (docs/ORDER_QUEUE.md
  // "Orders placed just before going offline"); none when the database itself answered.
  const cards = withRecentTables(await db.tables.listCards(), recentFor('tables', 'listCards', []));
  noteTableCards(cards); // running bills and the newest invoice, for temporary numbers offline (docs/ORDER_QUEUE.md)
  keepCardBillsReady(cards); // each open bill's orders kept on this computer, for Print Bill offline (docs/OFFLINE_BILLS.md)
  // Orders still in this computer's queue show on their tables, marked not synced (docs/ORDER_QUEUE.md).
  // ...and bills printed, completed or paid offline show as they will be once sent (docs/OFFLINE_BILLS.md).
  // ...and edits, removes, discounts and cancels made offline (docs/OFFLINE_EDITS.md).
  const actions = queuedActions();
  const edited = withEditsOnTables(cards, await editedOrders());
  const shown = withActionsOnTables(withPendingTables(edited, await listPendingOrders(), closedBills(actions)), actions);
  // Tiles in table number order, 1, 1a, 1b, 2 ... 10, not the database's text order (docs/DASHBOARD_TABLES.md "Tile order").
  return sortByTableNumber(shown);
}

/**
 * Record payment on a printed bill. Offline, on a bill with orders still in
 * the queue, or with anything still waiting, it is saved in the order queue
 * and sent in turn (docs/OFFLINE_BILLS.md).
 */
export function savePayment(payload: SavePaymentPayload): Promise<void> {
  return savePaymentOrQueue(payload, listTables);
}

// One read of open orders for the Dashboard Takeaway tab. A busy outlet has far
// fewer open orders than this; past it the tab says so and points to the Orders list.
const ACTIVE_TAKEAWAY_SCAN = 200;

/**
 * Dashboard Takeaway tab: every open takeaway / pickup / delivery order (anything
 * that is not dine-in), oldest first, with its order number and customer.
 * Uses list_orders (status 'active', the same rows and totals as the Orders list),
 * so no new database function is needed. The customer read is best-effort: the cards still show without it.
 */
export async function listActiveTakeaway(): Promise<ActiveTakeawayList> {
  const outletId = requireOutletId();
  let result: Awaited<ReturnType<typeof db.orderAdmin.listOrders>>;
  const filter = { status: 'active' as const, page: 1, pageSize: ACTIVE_TAKEAWAY_SCAN };
  try {
    result = await db.orderAdmin.listOrders(outletId, filter);
  } catch (err) {
    // Offline with no saved copy yet: still show the queued orders and the ones placed just before.
    if (
      !(offline.workingOffline() || classifyOrderError(err) === 'retry') ||
      ((await listPendingOrders()).length === 0 && recentFor('orderAdmin', 'listOrders', [outletId, filter]).length === 0)
    ) {
      throw err;
    }
    result = { rows: [], totalRows: 0 };
  }
  const placedJustBefore = recentFor('orderAdmin', 'listOrders', [outletId, filter]);
  const rows = result.rows.filter((r) => r.orderType !== DINE_IN_ORDER_TYPE);
    // Each order's bill kept on this computer, for Print Bill offline (docs/OFFLINE_BILLS.md).
    keepBillsReady(rows.map((r) => ({ ids: [r.orderId], total: r.totalAmount })));
  let customers = new Map<
    string,
    { orderNumber: number; customerName: string | null; customerPhone: string | null }
  >();
  try {
    const refs = await db.orderAdmin.listOrderCustomers(rows.map((r) => r.orderId));
    customers = new Map(refs.map((c) => [c.orderId, c]));
  } catch (err) {
    console.warn(
      '[takeaway] could not read customer names:',
      err instanceof Error ? err.message : err,
    );
  }
  const orders = rows
    .map((r) => {
      const c = customers.get(r.orderId);
      return {
        ...r,
        orderNumber: String(c?.orderNumber) ?? null,
        customerName: c?.customerName ?? null,
        customerPhone: c?.customerPhone ?? null,
      };
    })
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  const withPlaced = withRecentTakeaway(orders, placedJustBefore);
  // Takeaway orders still in this computer's queue, marked not synced, less those completed offline (docs/ORDER_QUEUE.md).
  const shown = withActionsOnTakeaway(
    withPendingTakeaway(withEditsOnTakeaway(withPlaced, await editedOrders()), await listPendingOrders()),
    queuedActions(),
  );
  noteRowsForActions(shown);
  return {
    orders: shown,
    truncated:
      result.rows.length >= ACTIVE_TAKEAWAY_SCAN && result.totalRows > ACTIVE_TAKEAWAY_SCAN,
  };
}

/**
 * Table Dashboard's Print bill on an Ordered (active) table card. Reuses the
 * phone's settle (orderManager.handleIncoming 'settle'): prints the whole
 * table batch as one bill, marks it printed, then marks the orders completed
 * so the card shows Occupied with payment pending. Already-settled orders
 * print nothing (use reprintTableBill for a duplicate).
 */
export async function settleTableBill(orderId: string): Promise<string | void> {
  // Offline, orders of the bill still in the queue, or anything waiting ahead: the bill is
  // printed here and the settle is sent later, behind the orders (docs/OFFLINE_BILLS.md).
  if (mustQueue(orderId)) return settleHere(orderId);
  let result: PrintOrderResponse;
  try {
    result = await printQueue.enqueue(() => orderManager.handleIncoming(orderId, 'settle'));
  } catch (err) {
    // The connection dropped before anything printed: print it here instead.
    if (classifyOrderError(err) === 'retry') return settleHere(orderId);
    throw err;
  }
  if (!result.success) throw new Error(result.message);
}

async function settleHere(orderId: string): Promise<string | void> {
  const card = findCardFor(await listTables(), orderId);
  if (!card) throw new Error('This bill is no longer on the Dashboard.');
  // Already printed: nothing to settle (Print duplicate bill reprints it).
  if (card.cardStatus !== 'active') return `The bill for Table ${card.tableNumber} is already printed. Use Print duplicate bill for a copy.`;
  return settleCardHere(card);
}

/**
 * A phone's Settle while this computer is offline or the queue is busy
 * (docs/OFFLINE_BILLS.md): the table's running bill, or one takeaway order by
 * number, printed here. Null when the request is not for this path.
 */
export async function settleForPhoneHere(
  req: { tableNumber: string } | { orderNumber: number },
): Promise<PrintOrderResponse> {
  if ('tableNumber' in req) {
    const cards = (await listTables()).filter(
      (c) => c.tableNumber.trim().toLowerCase() === req.tableNumber.trim().toLowerCase(),
    );
    if (cards.length === 0) return { success: false, orderId: '', message: `Table ${req.tableNumber} not found`, printStatus: 'failed', error: 'NOT_FOUND' };
    const running = cards.find((c) => c.cardStatus === 'active');
    if (!running) {
      return { success: true, orderId: '', message: 'Order already settled', printStatus: 'printed' };
    }
    const message = await settleCardHere(running);
    return { success: true, orderId: running.orderId ?? '', message, printStatus: 'printed' };
  }
  const order = (await listActiveTakeaway()).orders.find((o) => o.orderNumber === String(req.orderNumber) && !o.pendingSync);
  if (!order) return { success: false, orderId: '', message: `No open order #${req.orderNumber}`, printStatus: 'failed', error: 'NOT_FOUND' };
  const message = await settleOrderHere(order.orderId);
  return { success: true, orderId: order.orderId, message, printStatus: 'printed' };
}
