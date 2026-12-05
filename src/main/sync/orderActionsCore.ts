/**
 * orderActionsCore.ts
 * ---------------------------------------------------------------------------
 * Offline order actions (docs/ORDER_QUEUE.md "Order actions offline"): KOT
 * moves and Complete made while the database cannot be reached (or while
 * earlier requests still wait) go into the order queue behind the orders they
 * belong to, and are sent in turn. Until then the screens show them: this
 * file applies the waiting actions to what the KDS board, the Orders list and
 * the Dashboard read.
 *
 * An action names its order by id: a real order id, or "pending:<request id>"
 * for an order that is itself still in the queue (resolved to the real id
 * when that order is placed, which is always before, because the queue is
 * strictly in order).
 *
 * No Electron or database import: tested with npm run test:queue.
 * ---------------------------------------------------------------------------
 */
import type { ActiveTakeawayOrder, OrderListFilter, OrderListPage, OrderListRow } from '../../shared/types';
import type { KotBoard, KotCard, KotStatus } from '../../shared/types';
import type { TableCard } from '../../shared/types';
import { PENDING_ORDER_PREFIX } from '../../shared/orderQueueTypes';
import type { ClosedBill } from './pendingOrdersCore';

/** A dish of an order still in the queue: its line, to find the real dish once placed. */
export interface PendingItemRef {
  /** The id the board showed: "pending:<request id>:<line>". */
  id: string;
  menuItemId: string;
  /** Which line of that dish (0 = first line with this menu item). */
  nth: number;
}

export type OrderAction =
  | { op: 'kotMove'; orderId: string; toStatusId: string; fromStatusId: string; userId: string }
  | { op: 'kotMoveItems'; orderId: string; itemIds: string[]; toStatusId: string; fromStatusId: string; userId: string, pendingItems?: PendingItemRef[] }
  | { op: 'complete'; orderId: string, userId: string }
  | { op: 'completeInvoice'; invoiceNumber: string, userId: string}
    | BillAction
    | PaymentAction;

/**
 * A bill printed on this computer while it could not reach the database
 * (docs/OFFLINE_BILLS.md). `complete`: Print Bill on a running bill (the
 * orders are completed, as an online settle does); false: a takeaway bill
 * printed before Complete (only marks the bill printed). Order ids may be
 * "pending:<request id>" for orders still in the queue.
 */
export interface BillAction {
  op: 'bill';
  orderIds: string[];
  /** The number printed on the bill: the real invoice, or the temporary "off-..." one. */
  invoiceNumber: string | null;
  tableId: string | null;
  /** When it printed (kept by the database as printed_at / settled_at). */
  printedAt: string;
  complete: boolean;
}

/** Record payment on a printed bill, taken while offline (docs/OFFLINE_BILLS.md). */
export interface PaymentAction {
  op: 'payment';
  /** The bill's anchor order (real or "pending:<request id>"). */
  orderId: string;
  /** Every order on the bill, to find their final invoices once placed. */
  orderIds: string[];
  /** The bill paid: the real invoice or the temporary "off-..." one. */
  invoiceNumber: string | null;
  tableId: string | null;
  method: 'cash' | 'card' | 'upi' | 'part-payment';
  cashAmount?: number;
  cardAmount?: number;
  upiAmount?: number;
  /** The bill's total as shown (for the label). */
  amount: number;
  recordedAt: string;
}

/** A bill or a payment: money that changed hands on this computer, so it never stops trying by itself. */
export function isMoneyAction(a: unknown): boolean {
  const op = (a as { op?: unknown } | null)?.op;
  return op === 'bill' || op === 'payment';
}

/** The request id of a "pending:<request id>" order id, else null. */
export function pendingRequestId(orderId: string): string | null {
  return orderId.startsWith(PENDING_ORDER_PREFIX) ? orderId.slice(PENDING_ORDER_PREFIX.length) : null;
}

/** The lines of a queued order as the board shows them ("pending:<id>:<i>"), with which line of the same dish each is. */
export function pendingItemRefs(orderId: string, items: { menuItemId: string }[]): PendingItemRef[] {
  const seen = new Map<string, number>();
  return items.map((it, i) => {
    const nth = seen.get(it.menuItemId) ?? 0;
    seen.set(it.menuItemId, nth + 1);
    return { id: `${orderId}:${i}`, menuItemId: it.menuItemId, nth };
  });
}

/**
 * The real dish ids for dishes of a queued order, once it is placed: the
 * order's lines in the order they were saved, matched by dish and line.
 * Dishes not found are left out.
 */
export function resolvePendingItems(
  wanted: string[],
  refs: PendingItemRef[],
  placed: { orderItemId: string; menuItemId: string }[],
): string[] {
  const byDish = new Map<string, string[]>();
  for (const p of placed) {
    const list = byDish.get(p.menuItemId) ?? [];
    list.push(p.orderItemId);
    byDish.set(p.menuItemId, list);
  }
  const out: string[] = [];
  for (const id of wanted) {
    const r = refs.find((x) => x.id === id);
    const real = r ? byDish.get(r.menuItemId)?.[r.nth] : undefined;
    if (real) out.push(real);
  }
  return out;
}

/** A short line for the queue list and Order sync ("KOT · Table 4 → Ready"). */
export function actionLabel(a: OrderAction, what: string, stepName?: string): string {
  switch (a.op) {
    case 'kotMove':
      return `KOT · ${what} → ${stepName ?? 'next step'}`;
    case 'kotMoveItems':
      return `KOT · ${what} · ${a.itemIds.length} dish${a.itemIds.length === 1 ? '' : 'es'} → ${stepName ?? 'next step'}`;
    case 'complete':
      return `Complete · ${what}`;
    case 'completeInvoice':
      return `Complete · invoice ${a.invoiceNumber}`;
    case 'bill':
      return `${a.complete ? 'Bill' : 'Bill printed'} · ${what}${a.invoiceNumber ? ` · ${a.invoiceNumber}` : ''}`;
    case 'payment':
      return `Payment · ${what} · ${PAYMENT_NAMES[a.method]} ₹${a.amount.toFixed(2)}`;
  }
}

const PAYMENT_NAMES: Record<PaymentAction['method'], string> = {
  cash: 'Cash',
  card: 'Card',
  upi: 'UPI',
  'part-payment': 'Part payment',
};

// ---------------------------------------------------------------------------
// The waiting actions on the screens

/** Order ids and invoice numbers completed by waiting actions. */
export function completedBy(actions: OrderAction[]): { orderIds: Set<string>; invoices: Set<string> } {
  const orderIds = new Set<string>();
  const invoices = new Set<string>();
  for (const a of actions) {
    if (a.op === 'complete') orderIds.add(a.orderId);
    else if (a.op === 'completeInvoice') invoices.add(a.invoiceNumber);
    else if (a.op === 'bill' && a.complete) {
      // Print Bill offline completes its orders (by id: a queued round joins by its own id).
      for (const id of a.orderIds) orderIds.add(id);
      if (a.invoiceNumber) invoices.add(a.invoiceNumber);
    }
  }
  return { orderIds, invoices };
}

/**
 * Bills closed offline (printed, so they take no new rounds): their invoice
 * numbers. A round queued after that on the same table starts a new bill
 * (offlineNumbersCore.allocate), as the database will do.
 */
export function closedInvoices(actions: OrderAction[]): Set<string> {
  return new Set(closedBills(actions).map((b) => b.invoiceNumber).filter((x): x is string => !!x));
}

/** Bills closed by waiting actions (Print Bill offline, Complete of a whole invoice), for the Dashboard tiles. */
export function closedBills(actions: OrderAction[]): ClosedBill[] {
  const out: ClosedBill[] = [];
  for (const a of actions) {
    if (a.op === 'bill' && a.complete) out.push({ invoiceNumber: a.invoiceNumber, orderIds: a.orderIds });
    else if (a.op === 'completeInvoice') out.push({ invoiceNumber: a.invoiceNumber, orderIds: [] });
  }
  return out;
}

/** The order ids printed on a bill offline, for the DUPLICATE BILL heading of the next print. */
export function billPrintedBy(actions: OrderAction[]): Set<string> {
  const out = new Set<string>();
  for (const a of actions) if (a.op === 'bill') for (const id of a.orderIds) out.add(id);
  return out;
}

/** Whether a waiting payment pays this tile's bill. */
function paidBy(c: TableCard, payments: PaymentAction[]): boolean {
  return payments.some(
    (p) =>
      (p.tableId === null || p.tableId === c.tableId) &&
      ((!!p.invoiceNumber && p.invoiceNumber === c.invoiceNumber) || (!!c.orderId && p.orderIds.includes(c.orderId))),
  );
}

function isCompleted(row: { orderId: string; invoiceNumber?: string }, done: ReturnType<typeof completedBy>): boolean {
  return done.orderIds.has(row.orderId) || (!!row.invoiceNumber && done.invoices.has(row.invoiceNumber));
}

/** Orders list: rows completed offline show as completed, and leave the Active filter. */
export function withActionsOnRows(page: OrderListPage, actions: OrderAction[], filter: OrderListFilter): OrderListPage {
  const done = completedBy(actions);
  if (done.orderIds.size === 0 && done.invoices.size === 0) return page;
  let removed = 0;
  const rows: OrderListRow[] = [];
  for (const r of page.rows) {
    if (!isCompleted(r, done) || r.status === 'completed' || r.status === 'cancelled') {
      rows.push(r);
      continue;
    }
    if (filter.status === 'active') {
      removed += 1;
      continue;
    }
    rows.push({ ...r, status: 'completed' });
  }
  return removed === 0 && rows.every((r, i) => r === page.rows[i]) ? page : { rows, totalRows: Math.max(0, page.totalRows - removed) };
}

/** Takeaway tab: an order completed offline leaves it. */
export function withActionsOnTakeaway(orders: ActiveTakeawayOrder[], actions: OrderAction[]): ActiveTakeawayOrder[] {
  const done = completedBy(actions);
  if (done.orderIds.size === 0 && done.invoices.size === 0) return orders;
  return orders.filter((o) => !isCompleted(o, done));
}

/**
 * Dashboard tiles: a running bill whose orders were all completed offline
 * shows as a printed bill waiting for payment (as after Print Bill).
 */
export function withActionsOnTables(cards: TableCard[], actions: OrderAction[]): TableCard[] {
  const done = completedBy(actions);
  const payments = actions.filter((a): a is PaymentAction => a.op === 'payment');
  const settled = done.orderIds.size === 0 && done.invoices.size === 0 ? cards : settleCards(cards, done);
  return payments.length === 0 ? settled : withPayments(settled, payments);
}

/**
 * Bills paid offline leave the Dashboard (as once the database has the
 * payment): the tile goes, and a table left with no tile shows as free.
 */
function withPayments(cards: TableCard[], payments: PaymentAction[]): TableCard[] {
  const out: TableCard[] = [];
  for (const c of cards) {
    if (c.cardStatus !== 'completed' || !paidBy(c, payments)) {
      out.push(c);
      continue;
    }
    if (cards.some((x) => x.tableId === c.tableId && x !== c && !(x.cardStatus === 'completed' && paidBy(x, payments)))) continue;
    if (out.some((x) => x.tableId === c.tableId)) continue; // its free tile is already there
    out.push({
      tableId: c.tableId,
      tableNumber: c.tableNumber,
      // manualStatus: c.manualStatus,
      tableState: 'available',
      cardStatus: 'available',
      paymentRecorded: false,
      ...(c.floor !== undefined ? { floor: c.floor } : {}),
      ...(c.capacity !== undefined ? { capacity: c.capacity } : {}),
      ...(c.managedStatus !== undefined ? { managedStatus: c.managedStatus } : {}),
      ...(c.isActive !== undefined ? { isActive: c.isActive } : {}),
    });
  }
  return out;
}

function settleCards(cards: TableCard[], done: ReturnType<typeof completedBy>): TableCard[] {
  return cards.map((c) => {
    if (c.cardStatus !== 'active') return c;
    const ids = [...(c.orderIds ?? []), ...(c.pendingOrders ?? []).map((p) => `${PENDING_ORDER_PREFIX}${p.requestId}`)];
    const byInvoice = !!c.invoiceNumber && done.invoices.has(c.invoiceNumber);
    if (ids.length === 0 || !(byInvoice || ids.every((id) => done.orderIds.has(id)))) return c;
    return { ...c, cardStatus: 'completed', orderStatus: 'completed', paymentRecorded: false };
  });
}

/** The card's step: that of its least advanced live dish (as the database works it out). */
function cardStep(card: KotCard, sort: Map<string, KotStatus>): string {
  let best: KotStatus | undefined;
  for (const it of card.items) {
    if (it.isDeleted || it.statusCode === 'cancelled' || !it.statusId) continue;
    const s = sort.get(it.statusId);
    if (s && (!best || s.sortOrder < best.sortOrder)) best = s;
  }
  return best?.id ?? card.statusId;
}

/** KDS board: KOT and dish moves made offline, in the order they were made. */
export function withActionsOnBoard(board: KotBoard, actions: OrderAction[]): KotBoard {
  const moves = actions.filter((a) => a.op === 'kotMove' || a.op === 'kotMoveItems');
  if (moves.length === 0) return board;
  const steps = new Map(board.statuses.map((s) => [s.id, s]));
  const kots = board.kots.map((k) => ({ ...k, items: k.items.map((i) => ({ ...i })) }));
  for (const a of moves) {
    if (a.op !== 'kotMove' && a.op !== 'kotMoveItems') continue;
    const to = steps.get(a.toStatusId);
    if (!to) continue;
    for (const k of kots) {
      if (k.orderId !== a.orderId) continue;
      const pick = a.op === 'kotMoveItems' ? new Set(a.itemIds) : null;
      for (const it of k.items) {
        if (it.isDeleted || it.statusCode === 'cancelled') continue;
        if (pick ? !pick.has(it.id) : it.statusId !== a.fromStatusId) continue;
        it.statusId = to.id;
        it.statusCode = to.code;
      }
      k.statusId = cardStep(k, steps);
    }
  }
  return { ...board, kots };
}
