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
import type { KotBoard, KotCard } from '../../shared/types';
import type { TableCard } from '../../shared/types';
import { PENDING_ORDER_PREFIX, type OrderQueueJobState, type PendingSyncMark } from '../../shared/orderQueueTypes';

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
  items: { menuItemId: string; name: string; quantity: number; note: string | null }[];
  /** Estimates: the database recalculates them when it saves the order. */
  subtotal: number;
  tax: number;
  containerCharge: number;
  discountAmount: number;
  total: number;
  placedBy?: string;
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
    cancelledCount: 0,
    kitchen: null,
    pendingSync: markOf(p),
  };
}

/** Which queued orders a page of the Orders list shows: the Active or All filter, its search and dates. */
export function pendingForFilter(pending: PendingOrder[], filter: OrderListFilter): PendingOrder[] {
  if (filter.status && filter.status !== 'active') return [];
  return pending.filter((p) => {
    if (filter.search && !matchesSearch(p, filter.search)) return false;
    const day = localDate(p.createdAt);
    if (filter.from && day < filter.from) return false;
    if (filter.to && day > filter.to) return false;
    return true;
  });
}

/**
 * The Orders list page with the queued orders that fit the filter: on page 1,
 * newest first above the database's rows (the list is newest first); the
 * total counts them on every page.
 */
export function withPendingRows(page: OrderListPage, pending: PendingOrder[], filter: OrderListFilter): OrderListPage {
  const fit = pendingForFilter(pending, filter);
  if (fit.length === 0) return page;
  const rows =
    filter.page <= 1
      ? [...fit.map(pendingListRow).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)), ...page.rows]
      : page.rows;
  return { rows, totalRows: page.totalRows + fit.length };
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
 * Dashboard table tiles with the queued dine-in orders:
 *  - the table has a running bill: the queued orders join that tile (total
 *    included, "not synced" shown);
 *  - otherwise (free, or only printed bills): a running tile made of queued
 *    orders only takes the free tile's place, or is added after the printed ones.
 * Queued orders for a table not in the list (removed meanwhile) are left out.
 */
export function withPendingTables(cards: TableCard[], pending: PendingOrder[]): TableCard[] {
  const byTable = new Map<string, PendingOrder[]>();
  for (const p of pending) {
    if (p.orderType !== DINE_IN_ORDER_TYPE || !p.tableId) continue;
    const list = byTable.get(p.tableId) ?? [];
    list.push(p);
    byTable.set(p.tableId, list);
  }
  if (byTable.size === 0) return cards;

  const out: TableCard[] = [];
  const done = new Set<string>();
  const sum = (ps: PendingOrder[]) => round2(ps.reduce((n, p) => n + p.total, 0));
  const oldest = (ps: PendingOrder[]) =>
    ps.map((p) => p.createdAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0];

  for (const c of cards) {
    const ps = byTable.get(c.tableId);
    if (!ps || done.has(c.tableId)) {
      out.push(c);
      continue;
    }
    const tableCards = cards.filter((x) => x.tableId === c.tableId);
    const running = tableCards.find((x) => x.cardStatus === 'active');
    if (running) {
      if (c !== running) {
        out.push(c);
        continue;
      }
      out.push({
        ...c,
        orderTotalAmount: round2((c.orderTotalAmount ?? 0) + sum(ps)),
        pendingOrders: ps.map(markOf),
      });
      done.add(c.tableId);
      continue;
    }
    // No running bill: a tile of queued orders only.
    const tile: TableCard = {
      tableId: c.tableId,
      tableNumber: c.tableNumber,
     // manualStatus: c.manualStatus,
      orderIds: [],
      orderNumbers: [],
      orderStatus: 'open',
      tableState:'occupied',
      orderCreatedAt: oldest(ps),
      orderTotalAmount: sum(ps),
      orderDiscountAmount: round2(ps.reduce((n, p) => n + p.discountAmount, 0)),
      cardStatus: 'active',
      paymentRecorded: false,
      ...(c.floor !== undefined ? { floor: c.floor } : {}),
      ...(c.capacity !== undefined ? { capacity: c.capacity } : {}),
      ...(c.managedStatus !== undefined ? { managedStatus: c.managedStatus } : {}),
      ...(c.isActive !== undefined ? { isActive: c.isActive } : {}),
      pendingSince: oldest(ps),
      pendingOrders: ps.map(markOf),
    };
    if (c.cardStatus === 'available') {
      out.push(tile); // takes the free tile's place
    } else {
      // Printed bills first, the new running tile after the table's last one.
      out.push(c);
      const last = tableCards[tableCards.length - 1];
      if (c === last) out.push(tile);
      else continue;
    }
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
      id: `${pendingId(p.requestId)}:${i}`,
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

/** The KDS board with the queued orders added to its first step (the step marked initial, else the first shown). */
export function withPendingKots(board: KotBoard, pending: PendingOrder[]): KotBoard {
  if (pending.length === 0) return board;
  const steps = [...board.statuses].sort((a, b) => a.sortOrder - b.sortOrder);
  const first = steps.find((s) => s.isInitial && s.showOnBoard) ?? steps.find((s) => s.showOnBoard) ?? steps[0];
  if (!first) return board;
  return { ...board, kots: [...board.kots, ...pendingKotCards(pending, first.id, first.code)] };
}
