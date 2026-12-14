/**
 * offlineBills.ts
 * ---------------------------------------------------------------------------
 * Bills, payments and settling a table without the database
 * (docs/OFFLINE_BILLS.md). When this computer is offline, when the bill has
 * orders still in the order queue, or when anything is still waiting in the
 * queue, Print Bill (settle), Print duplicate bill, a takeaway bill and
 * Record payment are handled here:
 *
 *  - the bill is built from this computer's copy of its orders
 *    (`db.orders.fetchBillOrders`, kept fresh by keepBillsReady) and its
 *    queued orders (offlineBillsCore.ts), and printed at once through the
 *    print queue, on the same printers as always;
 *  - what the database must know (bill printed and orders completed, or the
 *    payment) is saved in the order queue as an action behind the orders and
 *    sent in turn (orderActions.ts, senders 'bill' and 'payment');
 *  - the screens show it at once (orderActionsCore.withActionsOnTables etc.).
 *
 * Online with an empty queue every one of these goes straight to the
 * database as before (orderManager, ordersListManager, dashboardManager).
 * ---------------------------------------------------------------------------
 */
import { db, offline } from '../data';
import { config } from '../config';
import { printQueue } from '../printers/printQueueManager';
import { printOrderEscpos } from '../printers/printerManager';
import { menuById, pricedLine } from '../orderPricing';
import type { BillOrders } from '../data/ports';
import { DINE_IN_ORDER_TYPE, type TableCard } from '../../shared/types';
import type { SavePaymentPayload } from '../../shared/types';
import { listPendingOrders } from './orderQueue';
import { mustQueue, queueAction, queuedActions, titleOf } from './orderActions';
import { actionLabel, billPrintedBy, pendingRequestId, type BillAction, type PaymentAction } from './orderActionsCore';
import { classifyOrderError } from './orderQueueCore';
import {
  buildOfflineBill,
  cardInvoice,
  cardOrderIds,
  copyIsCurrent,
  findCardFor,
  pricePendingOrder,
  syncedTotal,
  type PricedPendingOrder,
} from './offlineBillsCore';
import { OFFLINE_PREFIX } from './offlineNumbersCore';
import { withEditsOnBillOrders } from './offlineBillsCore';
import { editedOrders } from './offlineEdits';
import { recentByIds } from './recentOrders';
import { getPrinterFor } from '../settings/settingsManager';

export const NOT_SAVED_BILL =
  "This bill's orders are not saved on this computer yet, so it cannot be printed without the internet. Print it when the connection is back.";

/** The queued orders with these ids ("pending:<request id>"), priced from this computer's menu. */
async function pricedPending(ids: string[]): Promise<PricedPendingOrder[]> {
  const wanted = new Set(ids.map(pendingRequestId).filter((x): x is string => !!x));
  if (wanted.size === 0) return [];
  const pending = (await listPendingOrders()).filter((p) => wanted.has(p.requestId));
  const rates = await db.orderEntry.getTaxRates();
  const menu = menuById();
  return pending.map((p) =>
    pricePendingOrder(p, (id, qty) => {
      const m = menu.get(String(id));
      return m ? { line: pricedLine(m, qty, rates), name: typeof m.name === 'string' ? m.name : undefined } : null;
    }),
  );
}

/** The bill's orders in the database, from the database or this computer's copy. */
async function syncedOrders(ids: string[]): Promise<BillOrders | null> {
  const real = ids.filter((id) => !pendingRequestId(id)).sort();
  if (real.length === 0) return null;
  try {
    return withEditsOnBillOrders(await db.orders.fetchBillOrders(real), await editedOrders());
  } catch (err) {
    if (classifyOrderError(err) === 'retry' || offline.workingOffline()) throw new Error(NOT_SAVED_BILL);
    throw err;
  }
}

/**
 * The bill's orders in the database, and its orders placed here just before the connection dropped that the
 * saved copy lacks (docs/ORDER_QUEUE.md "Orders placed just before going offline"): those are priced like
 * queued orders, by their real order number.
 */
async function syncedAndPlaced(ids: string[]): Promise<{ synced: BillOrders | null; placed: PricedPendingOrder[] }> {
  try {
    return { synced: await syncedOrders(ids), placed: [] };
  } catch (err) {
    const recent = recentByIds(ids);
    if (!(err instanceof Error && err.message === NOT_SAVED_BILL) || recent.length === 0) throw err;
    const placedIds = new Set(recent.map((r) => r.orderId));
    const synced = await syncedOrders(ids.filter((id) => !placedIds.has(id)));
    const rates = await db.orderEntry.getTaxRates();
    const menu = menuById();
    const placed = recent.map((r) =>
      pricePendingOrder(
        { ...r, ref: String(r.orderNumber), invoiceRef: r.invoiceNumber, state: 'sending', waitingForConnection: false },
        (id, qty) => {
          const m = menu.get(String(id));
          return m ? { line: pricedLine(m, qty, rates), name: typeof m.name === 'string' ? m.name : undefined } : null;
        },
      ),
    );
    return { synced, placed };
  }
}

async function buildBill(ids: string[], invoiceNumber: string | null, table: { tableNumber?: string | null; floor?: string | null }) {
  const [{ synced, placed }, queued] = await Promise.all([syncedAndPlaced(ids), pricedPending(ids)]);
  const pending = [...placed, ...queued];
  const bill = buildOfflineBill({
    synced,
    pending,
    invoiceNumber,
    tableNumber: table.tableNumber ?? null,
    ...(table.floor !== undefined ? { tableFloor: table.floor || null } : {}),
    outletId: config.outletId,
  });
  // Printed before (online, or offline and not sent yet) for every order on it: a duplicate.
  const printed = billPrintedBy(queuedActions());
  const syncedPrinted = (synced?.orders ?? []).every((o) => o.isPrinted === true || printed.has(o.id));
  const pendingPrinted = ids.filter((id) => pendingRequestId(id)).every((id) => printed.has(id));
  return { bill, alreadyPrinted: syncedPrinted && pendingPrinted };
}

async function print(bill: ReturnType<typeof buildOfflineBill>, duplicate: boolean): Promise<string | null> {

  const targetRole = bill.orderType === DINE_IN_ORDER_TYPE ? 'waiter' : 'kitchen';
      const targetPrinter = getPrinterFor(targetRole);
      if (!targetPrinter) {
            const roleLabel = targetRole === 'waiter' ? 'Waiter' : 'Kitchen';
            const msg = `No ${roleLabel.toLowerCase()} printer configured. Add a "${roleLabel}" printer in Settings to print KOTs.`;
  
            return msg;
          }

  const outcome = await printQueue.enqueue(() => printOrderEscpos(bill, targetPrinter, duplicate));
  //return describePartial(outcome);
  return `printed ${bill.invoiceNumber}`
}

function tableTitle(c: TableCard): string {
  return `Table ${c.tableNumber}`;
}

/**
 * Print Bill on a running Dashboard tile, here: prints the whole bill (its
 * orders and its queued orders), then queues the settle (bill printed, orders
 * completed) behind the orders. The tile turns Unpaid at once.
 */
export async function settleCardHere(card: TableCard): Promise<string> {
  const ids = cardOrderIds(card);
  if (ids.length === 0) throw new Error('This table has no orders to bill.');
  const invoiceNumber = cardInvoice(card);
  const { bill, alreadyPrinted } = await buildBill(ids, invoiceNumber, card);
  const partial = await print(bill, alreadyPrinted);
  const action: BillAction = {
    op: 'bill',
    orderIds: ids,
    invoiceNumber,
    tableId: card.tableId,
    printedAt: new Date().toISOString(),
    complete: true,
  };
  queueAction(action, actionLabel(action, tableTitle(card)));
  const msg = `Bill printed for Table ${card.tableNumber} (${invoiceNumber ?? 'no invoice yet'}); it is sent to the database with the orders.`;
  return partial ? `${msg} ${partial}` : msg;
}

/**
 * Print duplicate bill (a settled tile) or a bill of a running tile from the
 * Orders list, here. A bill not printed before is queued as printed (not
 * completed), like the online reprint.
 */
export async function reprintCardHere(card: TableCard): Promise<void> {
  const ids = cardOrderIds(card);
  const invoiceNumber = cardInvoice(card);
  const { bill, alreadyPrinted } = await buildBill(ids, invoiceNumber, card);
  const duplicate = alreadyPrinted || card.cardStatus === 'completed';
  await print(bill, duplicate);
  if (!duplicate) {
    const action: BillAction = { op: 'bill', orderIds: ids, invoiceNumber, tableId: card.tableId, printedAt: new Date().toISOString(), complete: false };
    queueAction(action, actionLabel(action, tableTitle(card)));
  }
}

/**
 * A phone's Settle of a takeaway order, here: prints its bill and queues it as
 * printed and completed.
 */
export async function settleOrderHere(orderId: string): Promise<string> {
  const { bill, alreadyPrinted } = await buildBill([orderId], null, {});
  const partial = await print(bill, alreadyPrinted);
  const action: BillAction = { op: 'bill', orderIds: [orderId], invoiceNumber: bill.invoiceNumber ?? null, tableId: null, printedAt: new Date().toISOString(), complete: true };
  queueAction(action, actionLabel(action, titleOf(orderId)));
  return partial ?? 'Bill printed and order settled on the desktop; it is sent to the database when the connection is back.';
}

/** One order's bill here (a takeaway order, or an Orders list row whose tile is not on the Dashboard). */
export async function reprintOrderHere(orderId: string, invoiceNumber?: string | null): Promise<void> {
  const ids = [orderId];
  const pending = pendingRequestId(orderId) ? (await listPendingOrders()).find((p) => p.requestId === pendingRequestId(orderId)) : undefined;
  const inv = invoiceNumber ?? pending?.invoiceRef ?? null;
  const { bill, alreadyPrinted } = await buildBill(ids, inv, { tableNumber: pending?.tableNumber ?? null, ...(pending ? { floor: pending.tableFloor } : {}) });
  await print(bill, alreadyPrinted);
  if (!alreadyPrinted) {
    const action: BillAction = { op: 'bill', orderIds: ids, invoiceNumber: bill.invoiceNumber ?? inv, tableId: null, printedAt: new Date().toISOString(), complete: false };
    queueAction(action, actionLabel(action, titleOf(orderId)));
  }
}

/**
 * Record payment, here: offline, on a bill with orders still in the queue (or
 * a temporary "off-" bill), or with anything still waiting in the queue. The
 * payment is queued behind the bill and the orders; the tile leaves the
 * Dashboard at once. Online with an empty queue: straight to the database,
 * queued instead if the connection drops during the call.
 */
export async function savePaymentOrQueue(payload: SavePaymentPayload, cards: () => Promise<TableCard[]>): Promise<void> {
  const local =
    mustQueue(payload.invoiceNumber) || (payload.invoiceNumber?.startsWith(OFFLINE_PREFIX) ?? false);
  if (!local) {
    try {
      await db.tables.savePayment(payload);
      return;
    } catch (err) {
      if (classifyOrderError(err) !== 'retry') throw err;
      // The connection dropped: keep the payment for later.
    }
  }
  const all = await cards();
  const card =
    all.find((c) => c.cardStatus === 'completed' && !!payload.invoiceNumber && cardInvoice(c) === payload.invoiceNumber) ??
    findCardFor(all, payload.invoiceNumber);
  const total = card ? card.orderTotalAmount ?? 0 : 0;
  if (payload.method === 'part-payment' && card) {
    const sum = (payload.cashAmount ?? 0) + (payload.cardAmount ?? 0) + (payload.upiAmount ?? 0);
    if (Math.round(sum * 100) !== Math.round(total * 100)) {
      throw new Error(`Cash + Card + UPI (${sum.toFixed(2)}) must equal the bill total (${total.toFixed(2)}).`);
    }
  }
  const action: PaymentAction = {
    op: 'payment',
    orderId: payload.invoiceNumber,
    orderIds: card ? cardOrderIds(card) : [payload.invoiceNumber],
    invoiceNumber: payload.invoiceNumber ?? (card ? cardInvoice(card) : null),
    tableId: card?.tableId ?? null,
    method: payload.method,
    ...(payload.method === 'part-payment'
      ? { cashAmount: payload.cashAmount ?? 0, cardAmount: payload.cardAmount ?? 0, upiAmount: payload.upiAmount ?? 0 }
      : {}),
    amount: total,
    recordedAt: new Date().toISOString(),
  };
  queueAction(action, actionLabel(action, card ? tableTitle(card) : titleOf(payload.invoiceNumber)));
}

// ---------------------------------------------------------------------------
// Keeping each open bill's orders on this computer

const MAX_READS_PER_RUN = 25;
let keeping = false;

/**
 * Reads again, into this computer's copy, the orders of every open bill whose
 * saved copy no longer matches the tile (a new round, an edit, a discount),
 * so Print Bill works the moment the connection drops. Called with the
 * database's tiles after each Dashboard read and each refresh of the copy
 * (every 5 minutes); an unchanged bill costs no read. Never throws.
 */
export function keepBillsReady(bills: { ids: string[]; total: number }[]): void {
  if (keeping || offline.monitor.isOffline() || !offline.getStore()) return;
  keeping = true;
  void (async () => {
    let reads = 0;
    try {
      for (const b of bills) {
        if (reads >= MAX_READS_PER_RUN) break;
        const ids = b.ids.filter((id) => !pendingRequestId(id)).sort();
        if (ids.length === 0) continue;
        if (copyIsCurrent(offline.facade.peekCopy<BillOrders>('orders', 'fetchBillOrders', [ids]), ids, b.total)) continue;
        reads += 1;
        await db.orders.fetchBillOrders(ids); // saved in the copy by the offline wrapper
      }
    } catch (err) {
      console.warn('[offlineBills] could not save a bill for offline:', err instanceof Error ? err.message : err);
    } finally {
      keeping = false;
    }
  })();
}

/** The Dashboard tiles' bills (as the database gave them), for keepBillsReady. */
export function keepCardBillsReady(cards: TableCard[]): void {
  keepBillsReady(
    cards
      .filter((c) => c.cardStatus !== 'available' && !c.pendingOrders?.length)
      .map((c) => ({ ids: cardOrderIds(c), total: syncedTotal(c) })),
  );
}
