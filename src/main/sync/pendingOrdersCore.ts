/**
 * pendingOrdersCore.ts
 * ---------------------------------------------------------------------------
 * Queued orders on the screens (docs/ORDER_QUEUE.md "Queued orders on the
 * screens"). An order placed while the database cannot be reached waits in
 * this computer's queue; until it is synced it is added to what the Orders
 * list, the Dashboard (tables and Takeaway tab) and the KDS board read, marked
 * "Not synced". These rows and cards carry `pendingSync` and an id that starts
 * with "pending:", so the screens show them read-only.
 *
 * No Electron or database import: tested with npm run test:queue.
 * ---------------------------------------------------------------------------
 */
import { DINE_IN_ORDER_TYPE, type ActiveTakeawayOrder, type OrderListFilter, type OrderListPage, type OrderListRow } from '../../shared/types';
import type { InvoiceOrderView, KotBoard, KotCard, KotWorkflow } from '../../shared/types';
import type { ManagedTable, TableCard } from '../../shared/types';
import type { UnprintedKot, OrderDetailItem } from '../../shared/types';
import { PENDING_ORDER_PREFIX, type OrderQueueJobState, type PendingSyncMark } from '../../shared/orderQueueTypes';

/** A bill closed on this computer (printed offline, or completed): its number and the orders on it. */
export interface ClosedBill {
  invoiceNumber: string | null;
  orderIds: string[];
}

/** What the screens need to know of one queued order. */
export interface PendingOrder {
  requestId: string;
  kind: 'pos' | 'phone' | 'action';
  createdAt: string;
  state: OrderQueueJobState;
  waitingForConnection: boolean;
  /** "off-118" or "Q-7F3C". */
  ref: string;
  invoiceRef: string | null;
  orderType: 'dine_in' | 'pickup' | 'takeaway';
  tableId: string | null;
  tableNumber: string | null;
  tableFloor: string | null;
  customerName: string | null;
  customerPhone: string | null;
  notes: string | null;
  /**
   * `line`: where the dish is in the request (its id is `pending:<request id>:<line>`), kept when an edit removes other
   * lines; `nth`: which of the same dish it is (to find the real line once placed). Set by applyEditsToPending.
   */
  items: { menuItemId: string; name: string; quantity: number; note: string | null; line?: number; nth?: number; unitPrice?: number }[];
  /** Estimates: the database recalculates them when it saves the order. */
  subtotal: number;
  tax: number;
  containerCharge: number;
  discountAmount: number;
  total: number;
  placedBy?: string;
    /** Its KOT was printed on this computer while it waited (printQueuedKot). */
  kotPrinted?: boolean;
  /** Cancelled offline (docs/OFFLINE_EDITS.md): listPendingOrders leaves it out unless asked. */
  cancelled?: boolean;
}

export function pendingId(requestId: string): string {
  return `${PENDING_ORDER_PREFIX}${requestId}`;
}

export function isPendingId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(PENDING_ORDER_PREFIX);
}

export function markOf(p: PendingOrder): PendingSyncMark {
  return {
    requestId: p.requestId,
    ref: p.ref,
    invoiceRef: p.invoiceRef,
    state: p.state,
    waitingForConnection: p.waitingForConnection,
    total: p.total,
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const itemCount = (p: PendingOrder) => p.items.reduce((n, i) => n + i.quantity, 0);

/** YYYY-MM-DD in this computer's time zone (the Orders list's From / To). */
function localDate(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function matchesSearch(p: PendingOrder, search: string): boolean {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  return [p.ref, p.invoiceRef, p.tableNumber, p.customerName, p.customerPhone, 'not synced', 'pending']
    .filter((v): v is string => typeof v === 'string')
    .some((v) => v.toLowerCase().includes(q));
}

/** An Orders list row for a queued order. Its status is 'open' (it will be once placed). */
export function pendingListRow(p: PendingOrder): OrderListRow {
  return {
    orderSource: p.kind === 'phone' ? 'mobile' : 'pos',
    orderId: pendingId(p.requestId),
    orderNumber:'',
    discountValue: p.discountAmount,
    orderType: p.orderType,
    createdAt: p.createdAt,
    itemCount: itemCount(p),
    subtotalAmount: p.subtotal,
    taxAmount: p.tax,
    containerChargeAmount: p.containerCharge,
    discountAmount: p.discountAmount,
    totalAmount: p.total,
    status: 'open',
    ...(p.orderType === DINE_IN_ORDER_TYPE && p.tableId ? { tableId: p.tableId } : {}),
    ...(p.orderType === DINE_IN_ORDER_TYPE && p.tableNumber ? { tableNumber: p.tableNumber } : {}),
    ...(p.invoiceRef ? { invoiceNumber: p.invoiceRef } : {}),
    orderCount: 1,
    cancelledCount: p.cancelled ? 1 : 0,
    kitchen: null,
    pendingSync: markOf(p),
  };
}

/** Which queued orders a page of the Orders list shows: the Active or All filter, its search and dates. */
export function pendingForFilter(pending: PendingOrder[], filter: OrderListFilter): PendingOrder[] {
  if (filter.status === 'completed') return [];
  return pending.filter((p) => {
    // Cancelled offline (docs/OFFLINE_EDITS.md): under All and Cancelled only; the others are Active and All.
    if (p.cancelled ? filter.status === 'active' : filter.status === 'cancelled') return false;
    if (filter.search && !matchesSearch(p, filter.search)) return false;
    const day = localDate(p.createdAt);
    if (filter.from && day < filter.from) return false;
    if (filter.to && day > filter.to) return false;
    return true;
  });
}

/** Where the orders of a row were placed, once queued orders join it. */
function joinSource(a: OrderListRow['orderSource'], ps: PendingOrder[]): OrderListRow['orderSource'] {
  const kinds = new Set<string>([a, ...ps.map((p) => (p.kind === 'phone' ? 'mobile' : 'pos'))]);
  return kinds.size > 1 || kinds.has('mixed') ? 'mixed' : a;
}

/** A row with queued orders of the same bill added: totals and item counts summed, the queued orders listed. */
function joinPending(row: OrderListRow, ps: PendingOrder[]): OrderListRow {
  const sum = (f: (p: PendingOrder) => number) => ps.reduce((n, p) => n + f(p), 0);
  return {
    ...row,
    orderSource: joinSource(row.orderSource, ps),
    itemCount: row.itemCount + sum(itemCount),
    subtotalAmount: round2(row.subtotalAmount + sum((p) => p.subtotal)),
    taxAmount: round2(row.taxAmount + sum((p) => p.tax)),
    containerChargeAmount: round2(row.containerChargeAmount + sum((p) => p.containerCharge)),
    discountAmount: round2(row.discountAmount + sum((p) => p.discountAmount)),
    totalAmount: round2(row.totalAmount + sum((p) => p.total)),
    orderCount: row.orderCount + ps.length,
    pendingOrders: [...(row.pendingOrders ?? []), ...ps.map(markOf)],
  };
}

/**
 * The queued orders grouped by bill number (2026-12-10): orders that share a
 * bill number make one group, oldest first; an order with no bill number is a
 * group of its own. Groups come newest first (by their newest order).
 */
export function pendingByInvoice(pending: PendingOrder[]): PendingOrder[][] {
  const groups = new Map<string, PendingOrder[]>();
  for (const p of [...pending].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
    const key = p.invoiceRef ?? pendingId(p.requestId);
    const list = groups.get(key) ?? [];
    list.push(p);
    groups.set(key, list);
  }
  const newest = (ps: PendingOrder[]) => Date.parse(ps[ps.length - 1].createdAt);
  return [...groups.values()].sort((a, b) => newest(b) - newest(a));
}

/**
 * One Orders list row for a group of queued orders with the same bill number:
 * the first (oldest) order's row with the others added; `pendingSync` is its
 * newest order's mark (its id is the one Print uses), `pendingOrders` all of
 * them. A single order keeps the plain row.
 */
export function pendingGroupRow(ps: PendingOrder[]): OrderListRow {
  const newest = ps[ps.length - 1];
  if (ps.length === 1) return pendingListRow(newest);
  const first = pendingListRow(ps[0]);
  const row = joinPending({ ...first, pendingOrders: [first.pendingSync!] }, ps.slice(1));
  return { ...row, orderId: pendingId(newest.requestId), pendingSync: markOf(newest) };
}

/**
 * The Orders list page with the queued orders that fit the filter, grouped by
 * bill number like the database's rows (2026-12-10). On page 1: a queued
 * order whose bill is on the page (a round added to a table's running bill)
 * joins that row, and the row moves to the top; the other queued orders make
 * one row per bill. Rows with queued orders come first, newest first (the list
 * is newest first). The total counts the added rows on every page.
 */
export function withPendingRows(page: OrderListPage, pending: PendingOrder[], filter: OrderListFilter): OrderListPage {
  const fit = pendingForFilter(pending, filter);
  if (fit.length === 0) return page;
  // Orders cancelled offline are rows of their own; the rest are grouped by bill.
  const groups = [...pendingByInvoice(fit.filter((p) => !p.cancelled)), ...fit.filter((p) => p.cancelled).map((p) => [p])];
  if (filter.page > 1) return { rows: page.rows, totalRows: page.totalRows + groups.length };
  const joined = new Set<OrderListRow>();
  const top: OrderListRow[] = [];
  for (const ps of groups) {
    const inv = ps[0].invoiceRef;
    const row = inv && !ps[0].cancelled ? page.rows.find((r) => !r.pendingSync && r.invoiceNumber === inv && !joined.has(r)) : undefined;
    if (row) {
      joined.add(row);
      top.push(joinPending(row, ps));
    } else {
      top.push(pendingGroupRow(ps));
    }
  }
  return {
    rows: [...top, ...page.rows.filter((r) => !joined.has(r))],
    totalRows: page.totalRows + groups.length - joined.size,
  };
}

/** Takeaway tab cards for queued pickup orders. */
export function pendingTakeaway(pending: PendingOrder[]): ActiveTakeawayOrder[] {
  return pending
    .filter((p) => p.orderType !== DINE_IN_ORDER_TYPE)
    .map((p) => ({ ...pendingListRow(p), orderNumber: '0', customerName: p.customerName, customerPhone: p.customerPhone }));
}

/** Adds the queued takeaway orders to the tab's list, oldest first like the rest. */
export function withPendingTakeaway(orders: ActiveTakeawayOrder[], pending: PendingOrder[]): ActiveTakeawayOrder[] {
  const extra = pendingTakeaway(pending);
  if (extra.length === 0) return orders;
  return [...orders, ...extra].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/**
 * Dashboard table tiles with the queued dine-in orders, one tile per bill,
 * the way the database will put them together:
 *  - a round printed on a bill offline (`closed`, Print Bill made offline)
 *    stays on that bill;
 *  - otherwise, while the table's running bill is open, a queued round joins
 *    that tile (total included, "not synced" shown), as the database joins it;
 *  - otherwise (no running bill, or it was printed offline) the rounds make a
 *    tile of queued orders only per temporary bill ("off-..."), carrying that
 *    bill number: it takes the free tile's place, or is added after the
 *    table's other tiles.
 * Queued orders for a table not in the list (removed meanwhile) are left out.
 */
export function withPendingTables(cards: TableCard[], pending: PendingOrder[], closed: ClosedBill[] = []): TableCard[] {
  const byTable = new Map<string, PendingOrder[]>();
  for (const p of pending) {
    if (p.orderType !== DINE_IN_ORDER_TYPE || !p.tableId) continue;
    const list = byTable.get(p.tableId) ?? [];
    list.push(p);
    byTable.set(p.tableId, list);
  }
  if (byTable.size === 0) return cards;
  const billOf = new Map<string, string>();
  for (const b of closed) for (const id of b.orderIds) if (isPendingId(id)) billOf.set(id, b.invoiceNumber ?? '');
  const closedInvoices = new Set(closed.map((b) => b.invoiceNumber).filter((x): x is string => !!x));

  const out: TableCard[] = [];
  const done = new Set<string>();
  const sum = (ps: PendingOrder[]) => round2(ps.reduce((n, p) => n + p.total, 0));
  const oldest = (ps: PendingOrder[]) =>
    ps.map((p) => p.createdAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0];

  for (const c of cards) {
    if (done.has(c.tableId)) continue; // its tiles were all added with its first one
    const ps = byTable.get(c.tableId);
    if (!ps || done.has(c.tableId)) {
      out.push(c);
      continue;
    }
    const tableCards = cards.filter((x) => x.tableId === c.tableId);
    const running = tableCards.find((x) => x.cardStatus === 'active');
    const runningOpen = !!running && !(running.invoiceNumber && closedInvoices.has(running.invoiceNumber));
    const joining: PendingOrder[] = [];
    // The other rounds, one tile per bill, oldest bill first.
    const bills = new Map<string, PendingOrder[]>();
    for (const p of ps) {
      const onBill = billOf.get(pendingId(p.requestId));
      if (onBill !== undefined ? !!running && onBill === running.invoiceNumber : runningOpen) {
        joining.push(p);
        continue;
      }
      const key = onBill ?? p.invoiceRef ?? '';
      bills.set(key, [...(bills.get(key) ?? []), p]);
    }
    const tiles: TableCard[] = [...bills.entries()].map(([invoice, list]) => ({
      tableId: c.tableId,
      tableNumber: c.tableNumber,
     // manualStatus: c.manualStatus,
     ...(invoice ? { invoiceNumber: invoice } : {}),
      orderIds: [],
      orderNumbers: [],
      orderStatus: 'open',
      tableState:'occupied',
      orderCreatedAt: oldest(list),
      orderTotalAmount: sum(list),
      orderDiscountAmount: round2(list.reduce((n, p) => n + p.discountAmount, 0)),
      cardStatus: 'active',
      paymentRecorded: false,
      ...(c.floor !== undefined ? { floor: c.floor } : {}),
      ...(c.capacity !== undefined ? { capacity: c.capacity } : {}),
      ...(c.managedStatus !== undefined ? { managedStatus: c.managedStatus } : {}),
      ...(c.isActive !== undefined ? { isActive: c.isActive } : {}),
      pendingSince: oldest(list),
      pendingOrders: list.map(markOf),
    }));

    // The table's tiles in their order, the running one with its joining rounds,
    // then the queued-only tiles (they take a free tile's place).
    for (const t of tableCards) {
      if (t === running && joining.length > 0) {
        out.push({ ...t, orderTotalAmount: round2((t.orderTotalAmount ?? 0) + sum(joining)), pendingOrders: joining.map(markOf) });
      } else if (t.cardStatus !== 'available' || tiles.length === 0) {
        out.push(t);
      }
    }
    out.push(...tiles);
    done.add(c.tableId);
  }
  return out;
}

/** KDS cards for queued orders: in the board's first step, newest last. */
export function pendingKotCards(pending: PendingOrder[], initialStatusId: string, initialCode: string): KotCard[] {
  return pending.map((p) => ({
    id: pendingId(p.requestId),
    statusId: initialStatusId,
    createdAt: p.createdAt,
    orderId: pendingId(p.requestId),
    orderNumber: 0,
    orderType: p.orderType,
    tableNumber: p.orderType === DINE_IN_ORDER_TYPE ? p.tableNumber : null,
    customerName: p.customerName,
    notes: p.notes,
    floor: p.orderType === DINE_IN_ORDER_TYPE ? p.tableFloor : null,
    kotNo: 1,
    kotCount: 1,
    items: p.items.map((it, i) => ({
      id: `${pendingId(p.requestId)}:${it.line ?? i}`,
      name: it.name,
      quantity: it.quantity,
      note: it.note,
      isDeleted: false,
      statusId: initialStatusId,
      statusCode: initialCode,
    })),
    pendingSync: markOf(p),
  }));
}

/**
 * An empty KDS board made from the saved workflow, for the queued orders when
 * no board copy exists yet (offline, kotManager.getKotBoard). The allowed moves
 * are rebuilt the way save_kot_workflow stores them: each step to the next one,
 * plus each step's "Can go back to" (never from the starting step). Without
 * them the board had no forward step, so Mark all, dish taps and back moves
 * did nothing offline (fixed 2026-12-07).
 */
export function boardFromWorkflow(w: KotWorkflow, now: string): KotBoard {
  const saved = w.steps.map((s, pos) => ({ s, pos: pos + 1 })).filter((x) => x.s.id);
  const start = Math.max(saved.findIndex((x) => x.s.isInitial), 0);
  const idAt = new Map(saved.map((x) => [x.pos, x.s.id as string]));
  const transitions: KotBoard['transitions'] = [];
  saved.forEach((x, i) => {
    const id = x.s.id as string;
    if (i + 1 < saved.length) transitions.push({ from: id, to: saved[i + 1].s.id as string });
    if (i === start) return;
    for (const back of x.s.backTo ?? []) {
      const to = idAt.get(back);
      if (to && back < x.pos && !transitions.some((t) => t.from === id && t.to === to)) transitions.push({ from: id, to });
    }
  });
  return {
    now,
    statuses: saved.map(({ s }, i) => ({
      id: s.id as string,
      code: s.code,
      name: s.name,
      color: s.color,
      actionLabel: s.actionLabel,
      sortOrder: i,
      isInitial: i === start,
      isFinal: i === saved.length - 1,
      showOnBoard: s.showOnBoard,
    })),
    transitions,
    levels: w.levels,
    kots: [],
  };
}

/** The KDS board with the queued orders added to its first step (the step marked initial, else the first shown). */
export function withPendingKots(board: KotBoard, pending: PendingOrder[]): KotBoard {
  if (pending.length === 0) return board;
  const steps = [...board.statuses].sort((a, b) => a.sortOrder - b.sortOrder);
  const first = steps.find((s) => s.isInitial && s.showOnBoard) ?? steps.find((s) => s.showOnBoard) ?? steps[0];
  if (!first) return board;
  return { ...board, kots: [...board.kots, ...pendingKotCards(pending, first.id, first.code)] };
}

/**
 * Unprinted KOTs page (2026-12-07): the queued orders whose KOT has not printed
 * on this computer yet, after the database's rows. Oldest first, like the
 * database list; their id is pendingId(requestId), so Print KOT prints them
 * from the queue.
 */
export function withPendingUnprintedKots(rows: UnprintedKot[], pending: PendingOrder[]): UnprintedKot[] {
  const extra: UnprintedKot[] = pending
    .filter((p) => !p.kotPrinted)
    .map((p) => ({
      orderId: pendingId(p.requestId),
      orderNumber: 0,
      orderType: p.orderType,
      ...(p.tableNumber ? { tableNumber: p.tableNumber } : {}),
      ...(p.customerName ? { customerName: p.customerName } : {}),
      ...(p.notes ? { specialNotes: p.notes } : {}),
      placedAt: p.createdAt,
      orderSource: p.kind === 'phone' ? 'mobile' : 'pos',
      items: p.items.map((i) => ({ name: i.name, quantity: i.quantity, ...(i.note ? { note: i.note } : {}) })),
      pendingRef: p.ref,
    }));
  if (extra.length === 0) return rows;
  return [...rows, ...extra].sort((a, b) => Date.parse(a.placedAt) - Date.parse(b.placedAt));
}

/**
 * The order detail modal for a bill with orders still in the queue
 * (2026-12-07, docs/ORDER_DETAIL_MODAL.md "Orders not synced"): the queued
 * orders on this invoice (their temporary bill number, or the table's running
 * bill they joined) are added after the database's rounds, each as a round
 * titled with its temporary number and marked `pendingRef`, so the modal shows
 * them read-only. Prices come from this computer's menu (`unitPrice`, 0 for a
 * dish no longer on it). `synced` is null when the database's part could not
 * be read (offline and never saved here); `notice` then says so.
 */
export function withPendingInvoiceView(
  synced: InvoiceOrderView | null,
  pending: PendingOrder[],
  invoiceNumber: string,
  unitPrice: (menuItemId: string) => number | null,
  notice?: string,
): InvoiceOrderView {
  const base: InvoiceOrderView = synced ?? { orders: [], items: [], discounts: [] };
  const mine = pending
    .filter((p) => p.invoiceRef === invoiceNumber)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  if (mine.length === 0) return notice ? { ...base, notice } : base;
  // Grouping in the modal is by order number: the temporary one ("off-119" is
  // 119), or a negative stand-in so two queued rounds never share a group.
  const taken = new Set(base.orders.map((o) => o.orderNumber));
  const orders: InvoiceOrderView['orders'] = [];
  const items: OrderDetailItem[] = [];
  mine.forEach((p, n) => {
    const digits = /(\d+)$/.exec(p.ref)?.[1];
    let orderNumber = digits ? Number(digits) : -(n + 1);
    if (taken.has(orderNumber)) orderNumber = -(n + 1);
    taken.add(orderNumber);
    const id = pendingId(p.requestId);
    orders.push({ id, orderNumber, status: p.cancelled ? 'cancelled' : 'open', pendingRef: p.ref });
    p.items.forEach((it, i) => {
      const price = unitPrice(it.menuItemId) ?? 0;
      items.push({
        orderItemId: `${id}:${it.line ?? i}`,
        menuItemId: it.menuItemId,
        name: it.name,
        quantity: it.quantity,
        unitPrice: price,
        totalPrice: round2(price * it.quantity),
        isDeleted: false,
        ...(it.note ? { note: it.note } : {}),
        orderId: id,
        orderNumber,
      });
    });
  });
  return {
    orders: [...base.orders, ...orders],
    items: [...base.items, ...items],
    discounts: base.discounts ?? [],
    ...(notice ? { notice } : {}),
  };
}

/**
 * Tables page and New order's table list (2026-12-07): a table with dine-in
 * orders still in this computer's queue is occupied, the way the database
 * will count it once they are placed (`effectiveStatus` 'occupied' while it
 * carries a live order). Each queued order adds one live order. Phones read
 * the database's list only.
 */
export function withPendingManagedTables(rows: ManagedTable[], pending: PendingOrder[]): ManagedTable[] {
  const count = new Map<string, number>();
  for (const p of pending) {
    if (p.orderType !== DINE_IN_ORDER_TYPE || !p.tableId) continue;
    count.set(p.tableId, (count.get(p.tableId) ?? 0) + 1);
  }
  if (count.size === 0) return rows;
  return rows.map((t) => {
    const n = count.get(t.tableId);
    return n ? { ...t, effectiveStatus: 'occupied', activeOrderCount: t.activeOrderCount + n } : t;
  });
}
