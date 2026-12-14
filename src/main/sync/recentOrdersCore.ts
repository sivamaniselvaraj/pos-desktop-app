/**
 * recentOrdersCore.ts
 * ---------------------------------------------------------------------------
 * Orders placed just before going offline (2026-12-12, docs/ORDER_QUEUE.md
 * "Orders placed just before going offline"). An order that reached the
 * database leaves the order queue at once, but the screens' copies in the
 * local database (Dashboard tiles, Orders list, Takeaway tab, order details,
 * Tables page) only learn of it on their next online read. If the connection
 * drops in between, the order was in neither: the Order sync page listed it
 * as placed, but the Orders list and the Dashboard did not, and its bill
 * could not be viewed.
 *
 * Now each placed order is remembered here for 2 days with its final id and
 * numbers, and with the copies ("seen" keys) the database answered after it
 * was placed. A copy read before the order was placed gets it added; a copy
 * read after already has it from the database. These rows and tiles carry the
 * real order id and numbers (no "not synced" mark: the order is in the
 * database); only its dishes have no real line ids, so the order details show
 * them read-only (`placedHere`) until the connection is back.
 *
 * No Electron or database import: tested with npm run test:queue.
 * ---------------------------------------------------------------------------
 */
import { DINE_IN_ORDER_TYPE, type ActiveTakeawayOrder, type InvoiceOrderView, type OrderDetailItem, type OrderListFilter, type OrderListPage, type OrderListRow } from '../../shared/types';
import type { ManagedTable, TableCard } from '../../shared/types';

/** A placed order, as this computer sent it. */
export interface RecentOrder {
  requestId: string;
  orderId: string;
  orderNumber: number;
  invoiceNumber: string | null;
  kind: 'pos' | 'phone';
  /** When it was taken (the request) and when the database answered. */
  createdAt: string;
  placedAt: string;
  orderType: 'dine_in' | 'pickup' | 'takeaway';
  tableId: string | null;
  tableNumber: string | null;
  tableFloor: string | null;
  customerName: string | null;
  customerPhone: string | null;
  notes: string | null;
  items: { menuItemId: string; name: string; quantity: number; note: string | null; unitPrice?: number }[];
  subtotal: number;
  tax: number;
  containerCharge: number;
  discountAmount: number;
  total: number;
  /** Keys of the copies the database answered after it was placed: they have it already. */
  seen: string[];
}

/** How long a placed order is remembered (the order cache keeps copies 2 days too). */
export const RECENT_ORDER_DAYS = 2;
/** Newest kept; a busy day places far fewer orders between two refreshes of the copy. */
export const RECENT_ORDER_MAX = 200;
/** Copies remembered per order (Orders list searches add keys). */
const SEEN_MAX = 60;

const round2 = (n: number) => Math.round(n * 100) / 100;
const itemCount = (r: RecentOrder) => r.items.reduce((n, i) => n + i.quantity, 0);

export function parseRecentOrders(raw: string | null): RecentOrder[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter((r): r is RecentOrder => !!r && typeof (r as RecentOrder).orderId === 'string') : [];
  } catch {
    return [];
  }
}

/** The list without orders older than RECENT_ORDER_DAYS. */
export function pruneRecent(list: RecentOrder[], now: Date): RecentOrder[] {
  const cutoff = now.getTime() - RECENT_ORDER_DAYS * 24 * 60 * 60 * 1000;
  return list.filter((r) => Date.parse(r.placedAt) >= cutoff);
}

/** Adds a placed order (replacing one with the same order id), oldest dropped past RECENT_ORDER_MAX. */
export function addRecent(list: RecentOrder[], r: RecentOrder, now: Date): RecentOrder[] {
  const kept = pruneRecent(list, now).filter((x) => x.orderId !== r.orderId);
  return [...kept, r].slice(-RECENT_ORDER_MAX);
}

/**
 * The database answered the copy `key` with a read started at `startedAt`:
 * every order placed by then is in it. Returns null when nothing changed.
 */
export function markSeen(list: RecentOrder[], key: string, startedAt: string): RecentOrder[] | null {
  const at = Date.parse(startedAt);
  let changed = false;
  const out = list.map((r) => {
    if (Date.parse(r.placedAt) > at || r.seen.includes(key)) return r;
    changed = true;
    return { ...r, seen: [...r.seen, key].slice(-SEEN_MAX) };
  });
  return changed ? out : null;
}

/** The orders the copy `key` does not have yet (it was read before they were placed, or never online since). */
export function unseenBy(list: RecentOrder[], key: string | null): RecentOrder[] {
  if (!key) return [];
  return list.filter((r) => !r.seen.includes(key));
}

/** YYYY-MM-DD in this computer's time zone (the Orders list's From / To). */
function localDate(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Which placed orders a page of the Orders list shows: open orders, so Active and All, with its search and dates. */
export function recentForFilter(list: RecentOrder[], filter: OrderListFilter): RecentOrder[] {
  if (filter.status === 'completed' || filter.status === 'cancelled') return [];
  const q = (filter.search ?? '').trim().toLowerCase();
  return list.filter((r) => {
    if (q) {
      const fields = [String(r.orderNumber), r.invoiceNumber, r.tableNumber, r.customerName, r.customerPhone];
      if (!fields.some((v) => typeof v === 'string' && v.toLowerCase().includes(q))) return false;
    }
    const day = localDate(r.createdAt);
    if (filter.from && day < filter.from) return false;
    if (filter.to && day > filter.to) return false;
    return true;
  });
}

/** An Orders list row for a placed order: real id and numbers, status open. */
export function recentListRow(r: RecentOrder): OrderListRow {
  return {
  orderSource: r.kind === 'phone' ? 'mobile' : 'pos',
  orderId: r.orderId,
  orderType: r.orderType,
  createdAt: r.createdAt,
  itemCount: itemCount(r),
  subtotalAmount: r.subtotal,
  taxAmount: r.tax,
  containerChargeAmount: r.containerCharge,
  discountAmount: r.discountAmount,
  totalAmount: r.total,
  status: 'open',
  ...(r.orderType === DINE_IN_ORDER_TYPE && r.tableId ? { tableId: r.tableId } : {}),
  ...(r.orderType === DINE_IN_ORDER_TYPE && r.tableNumber ? { tableNumber: r.tableNumber } : {}),
  ...(r.invoiceNumber ? { invoiceNumber: r.invoiceNumber } : {}),
  orderCount: 1,
  cancelledCount: 0,
  kitchen: null,
  orderNumber: String(r.orderNumber),
  discountValue: 0,
};
}

function joinRow(row: OrderListRow, rs: RecentOrder[]): OrderListRow {
  const sum = (f: (r: RecentOrder) => number) => rs.reduce((n, r) => n + f(r), 0);
  const kinds = new Set<string>([row.orderSource, ...rs.map((r) => (r.kind === 'phone' ? 'mobile' : 'pos'))]);
  return {
    ...row,
    orderSource: kinds.size > 1 || kinds.has('mixed') ? 'mixed' : row.orderSource,
    itemCount: row.itemCount + sum(itemCount),
    subtotalAmount: round2(row.subtotalAmount + sum((r) => r.subtotal)),
    taxAmount: round2(row.taxAmount + sum((r) => r.tax)),
    containerChargeAmount: round2(row.containerChargeAmount + sum((r) => r.containerCharge)),
    discountAmount: round2(row.discountAmount + sum((r) => r.discountAmount)),
    totalAmount: round2(row.totalAmount + sum((r) => r.total)),
    orderCount: row.orderCount + rs.length,
  };
}

/**
 * The Orders list page (an older copy) with the placed orders it lacks, page 1
 * only: a round of a bill on the page joins that row (orders, items and total
 * added); the others make rows of their own (one per bill), newest first at
 * the top. Later pages count them in the total.
 */
export function withRecentRows(page: OrderListPage, recent: RecentOrder[], filter: OrderListFilter): OrderListPage {
  const fit = recentForFilter(recent, filter).filter((r) => !page.rows.some((row) => row.orderId === r.orderId));
  if (fit.length === 0) return page;
  const byBill = new Map<string, RecentOrder[]>();
  for (const r of [...fit].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
    const key = r.invoiceNumber ?? `order:${r.orderId}`;
    byBill.set(key, [...(byBill.get(key) ?? []), r]);
  }
  const groups = [...byBill.values()];
  const joinedRows = new Map<OrderListRow, RecentOrder[]>();
  const own: RecentOrder[][] = [];
  for (const rs of groups) {
    const inv = rs[0].invoiceNumber;
    const row = inv ? page.rows.find((x) => !x.pendingSync && x.invoiceNumber === inv) : undefined;
    if (row) joinedRows.set(row, rs);
    else own.push(rs);
  }
  if (filter.page > 1) return { ...page, totalRows: page.totalRows + own.length };
  const newest = (rs: RecentOrder[]) => Date.parse(rs[rs.length - 1].createdAt);
  const top = own
    .sort((a, b) => newest(b) - newest(a))
    .map((rs) => (rs.length === 1 ? recentListRow(rs[0]) : joinRow(recentListRow(rs[0]), rs.slice(1))));
  return {
    ...page,
    rows: [...top, ...page.rows.map((row) => (joinedRows.has(row) ? joinRow(row, joinedRows.get(row)!) : row))],
    totalRows: page.totalRows + own.length,
  };
}

/** The Takeaway tab's open orders (an older copy) with the placed pickup orders it lacks, oldest first. */
export function withRecentTakeaway(orders: ActiveTakeawayOrder[], recent: RecentOrder[]): ActiveTakeawayOrder[] {
  const extra = recent
    .filter((r) => r.orderType !== DINE_IN_ORDER_TYPE && !orders.some((o) => o.orderId === r.orderId))
    .map((r) => ({ ...recentListRow(r), orderNumber: String(r.orderNumber), customerName: r.customerName, customerPhone: r.customerPhone }));
  if (extra.length === 0) return orders;
  return [...orders, ...extra].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/**
 * Dashboard table tiles (an older copy) with the placed dine-in orders they
 * lack, the way the database has them: a round of the table's running bill
 * joins that tile (order ids, numbers and total); a round on another bill
 * makes a running tile of its own, taking a free tile's place. Orders already
 * on a tile, or for a table not in the list, are left out.
 */
export function withRecentTables(cards: TableCard[], recent: RecentOrder[]): TableCard[] {
  const onTiles = new Set(cards.flatMap((c) => [...(c.orderIds ?? []), ...(c.orderId ? [c.orderId] : [])]));
  const byTable = new Map<string, RecentOrder[]>();
  for (const r of [...recent].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
    if (r.orderType !== DINE_IN_ORDER_TYPE || !r.tableId || onTiles.has(r.orderId)) continue;
    byTable.set(r.tableId, [...(byTable.get(r.tableId) ?? []), r]);
  }
  if (byTable.size === 0) return cards;
  const out: TableCard[] = [];
  const done = new Set<string>();
  for (const c of cards) {
    if (done.has(c.tableId)) continue;
    const rs = byTable.get(c.tableId);
    if (!rs) {
      out.push(c);
      continue;
    }
    done.add(c.tableId);
    const tableCards = cards.filter((x) => x.tableId === c.tableId);
    const running = tableCards.find((x) => x.cardStatus === 'active');
    const joining = rs.filter((r) => running && (!r.invoiceNumber || !running.invoiceNumber || r.invoiceNumber === running.invoiceNumber));
    const bills = new Map<string, RecentOrder[]>();
    for (const r of rs) {
      if (joining.includes(r)) continue;
      const key = r.invoiceNumber ?? '';
      bills.set(key, [...(bills.get(key) ?? []), r]);
    }
    const sum = (list: RecentOrder[]) => round2(list.reduce((n, r) => n + r.total, 0));
    const tiles: TableCard[] = [...bills.entries()].map(([invoice, list]) => ({
      tableId: c.tableId,
      tableNumber: c.tableNumber,
      tableState: 'occupied',
      //manualStatus: c.manualStatus,
      ...(invoice ? { invoiceNumber: invoice } : {}),
      orderIds: list.map((r) => r.orderId),
      orderNumbers: list.map((r) => r.orderNumber),
      orderId: list[0].orderId,
      orderStatus: 'open',
      orderCreatedAt: list[0].createdAt,
      orderTotalAmount: sum(list),
      orderDiscountAmount: round2(list.reduce((n, r) => n + r.discountAmount, 0)),
      cardStatus: 'active',
      paymentRecorded: false,
      ...(c.floor !== undefined ? { floor: c.floor } : {}),
      ...(c.capacity !== undefined ? { capacity: c.capacity } : {}),
      //...(c.managedStatus !== undefined ? { managedStatus: c.managedStatus } : {}),
      ...(c.isActive !== undefined ? { isActive: c.isActive } : {}),
      pendingSince: list[0].createdAt,
    }));
    for (const t of tableCards) {
      if (t === running && joining.length > 0) {
        out.push({
          ...t,
          orderIds: [...(t.orderIds ?? (t.orderId ? [t.orderId] : [])), ...joining.map((r) => r.orderId)],
          orderNumbers: [...(t.orderNumbers ?? []), ...joining.map((r) => r.orderNumber)],
          orderTotalAmount: round2((t.orderTotalAmount ?? 0) + sum(joining)),
          orderDiscountAmount: round2((t.orderDiscountAmount ?? 0) + joining.reduce((n, r) => n + r.discountAmount, 0)),
          ...(t.pendingSince ? {} : { pendingSince: joining[0].createdAt }),
        });
      } else if (t.cardStatus !== 'available' || tiles.length === 0) {
        out.push(t);
      }
    }
    out.push(...tiles);
  }
  return out;
}

/** Tables page and New order's table list (an older copy): a table with a placed order it lacks is occupied. */
export function withRecentManagedTables(rows: ManagedTable[], recent: RecentOrder[]): ManagedTable[] {
  const count = new Map<string, number>();
  for (const r of recent) {
    if (r.orderType !== DINE_IN_ORDER_TYPE || !r.tableId) continue;
    count.set(r.tableId, (count.get(r.tableId) ?? 0) + 1);
  }
  if (count.size === 0) return rows;
  return rows.map((t) => {
    const n = count.get(t.tableId);
    return n ? { ...t, effectiveStatus: 'occupied', activeOrderCount: t.activeOrderCount + n } : t;
  });
}

/**
 * The order details of a bill (an older copy, or null when it was never saved
 * here) with its placed orders the copy lacks: each a round with its real
 * order number, marked `placedHere` (its dishes have no real line ids yet, so
 * they are read-only). Prices: what New order showed, else this computer's menu.
 */
export function withRecentInvoiceView(
  view: InvoiceOrderView | null,
  recent: RecentOrder[],
  invoiceNumber: string,
  unitPrice: (menuItemId: string) => number | null,
  notice?: string,
): InvoiceOrderView {
  const base: InvoiceOrderView = view ?? { orders: [], items: [], discounts: [] };
  const mine = recent
    .filter((r) => r.invoiceNumber === invoiceNumber && !base.orders.some((o) => o.id === r.orderId))
    .sort((a, b) => a.orderNumber - b.orderNumber);
  if (mine.length === 0) return notice ? { ...base, notice } : base;
  const items: OrderDetailItem[] = [];
  for (const r of mine) {
    r.items.forEach((it, i) => {
      const price = it.unitPrice ?? unitPrice(it.menuItemId) ?? 0;
      items.push({
        orderItemId: `recent:${r.orderId}:${i}`,
        menuItemId: it.menuItemId,
        name: it.name,
        quantity: it.quantity,
        unitPrice: price,
        totalPrice: round2(price * it.quantity),
        isDeleted: false,
        ...(it.note ? { note: it.note } : {}),
        orderId: r.orderId,
        orderNumber: r.orderNumber,
      });
    });
  }
  return {
    orders: [...base.orders, ...mine.map((r) => ({ id: r.orderId, orderNumber: r.orderNumber, status: 'open', placedHere: true }))],
    items: [...base.items, ...items],
    discounts: base.discounts ?? [],
    ...(notice ? { notice } : {}),
  };
}
