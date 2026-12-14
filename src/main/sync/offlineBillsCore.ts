/**
 * offlineBillsCore.ts
 * ---------------------------------------------------------------------------
 * Bills offline (docs/OFFLINE_BILLS.md): Print Bill, Print duplicate bill and
 * Record payment work while the database cannot be reached. The bill is
 * built here from this computer's copy of the bill's orders (kept by
 * offlineBills.keepBillsReady) and the orders still waiting in the order
 * queue (priced from this computer's menu), printed at once, and the bill or
 * payment is sent later behind the orders (orderActionsCore BillAction,
 * PaymentAction).
 *
 * The bill carries the invoice the database will have: the table's running
 * bill (a real number) or, for a bill made only of queued orders, their
 * temporary "off-2026-12-03-00044". Its Bill No. line lists the order numbers
 * and the temporary ones ("118, off-119").
 *
 * No Electron or database import: tested with npm run test:queue.
 * ---------------------------------------------------------------------------
 */
import { aggregateItems } from '../data/helpers';
import { applyDiscount, computeTotals, mergeTaxBreakdowns, type PricedLine } from '../../shared/orderTotals';
import type { FoodOrder, OrderItem } from '../../shared/types';
import type { TaxBreakdownLine } from '../../shared/types';
import type { TableCard } from '../../shared/types';
import { PENDING_ORDER_PREFIX } from '../../shared/orderQueueTypes';
import type { PendingOrder } from './pendingOrdersCore';
import { BillOrders } from '../data/ports';
import { EditedOrder } from './offlineEditsCore';

const r2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/** A queued order priced for its bill. */
export interface PricedPendingOrder {
  requestId: string;
  ref: string;
  invoiceRef: string | null;
  createdAt: string;
  orderType: 'dine_in' | 'pickup' | 'takeaway';
  customerName: string | null;
  customerPhone: string | null;
  notes: string | null;
  items: OrderItem[];
  subtotal: number;
  tax: number;
  containerCharge: number;
  discount: number;
  total: number;
  isComplimentary: boolean;
  taxBreakdown?: TaxBreakdownLine[];
}

/** How one menu item is priced on this computer (orderPricing.pricedLine), or null when it is not on the menu. */
export type LinePricer = (menuItemId: string, quantity: number) => { line: PricedLine; name?: string } | null;

/**
 * A queued order with prices from this computer's menu. Its totals are the
 * ones the screens showed (New order's, or the estimate for a phone order);
 * the tax lines are worked out from the menu, and left out (one "Tax" line)
 * if they do not add up to that tax, for example after a menu change.
 */
export function pricePendingOrder(p: PendingOrder, price: LinePricer): PricedPendingOrder {
  const lines: PricedLine[] = [];
  const items: OrderItem[] = [];
  p.items.forEach((it, i) => {
    const priced = price(it.menuItemId, it.quantity);
    if (priced) lines.push(priced.line);
    items.push({
      id: `${PENDING_ORDER_PREFIX}${p.requestId}:${i}`,
      menuItemId: it.menuItemId,
      name: it.name || priced?.name || 'Item',
      quantity: it.quantity,
      unitPrice: priced ? priced.line.unitPrice : 0,
    });
  });
  const comp = p.discountAmount > 0 && p.total === 0;
  const t = applyDiscount(
    computeTotals(lines, p.orderType === 'pickup'),
    p.discountAmount > 0 ? (comp ? { mode: 'complimentary' } : { mode: 'amount', value: p.discountAmount }) : null,
  );
  return {
    requestId: p.requestId,
    ref: p.ref,
    invoiceRef: p.invoiceRef,
    createdAt: p.createdAt,
    orderType: p.orderType,
    customerName: p.customerName,
    customerPhone: p.customerPhone,
    notes: p.notes,
    items,
    subtotal: p.subtotal,
    tax: p.tax,
    containerCharge: p.containerCharge,
    discount: p.discountAmount,
    total: p.total,
    isComplimentary: comp,
    ...(Math.abs(t.tax - p.tax) < 0.005 ? { taxBreakdown: t.breakdown } : {}),
  };
}

export interface OfflineBillInput {
  /** The bill's orders in the database (this computer's copy) and their items merged by dish. */
  synced: { orders: FoodOrder[]; items: OrderItem[] } | null;
  /** The bill's orders still in the queue, oldest first. */
  pending: PricedPendingOrder[];
  /** The number the bill carries: the real invoice or the temporary one. */
  invoiceNumber: string | null;
  tableNumber?: string | null;
  tableFloor?: string | null;
  outletId?: string;
}

/**
 * The bill as printOrder prints it: every order's lines merged by dish, the
 * totals and tax lines added up, the order numbers and temporary numbers on
 * the Bill No. line. Throws when there is nothing to put on it.
 */
export function buildOfflineBill(b: OfflineBillInput): FoodOrder {
  const orders = [...(b.synced?.orders ?? [])].sort((x, y) => x.orderNumber - y.orderNumber);
  if (orders.length === 0 && b.pending.length === 0) throw new Error('This bill has no orders to print.');
  const anchor = orders[0];
  const first = b.pending[0];
  const all = [
    ...orders.map((o) => ({ subtotal: o.subtotal, tax: o.tax, total: o.total, discount: o.discount ?? 0, container: o.containerCharge ?? 0, comp: o.isComplimentary === true, breakdown: o.taxBreakdown, createdAt: o.createdAt })),
    ...b.pending.map((p) => ({ subtotal: p.subtotal, tax: p.tax, total: p.total, discount: p.discount, container: p.containerCharge, comp: p.isComplimentary, breakdown: p.taxBreakdown, createdAt: p.createdAt })),
  ];
  const sum = (f: (x: (typeof all)[number]) => number) => r2(all.reduce((n, x) => n + f(x), 0));
  // A bill with an order that has no per-rate lines prints one "Tax" line (taxBillLines).
  const breakdown = all.every((x) => x.breakdown && x.breakdown.length > 0) ? mergeTaxBreakdowns(all.map((x) => x.breakdown)) : undefined;
  const items = aggregateItems([...(b.synced?.items ?? []), ...b.pending.flatMap((p) => p.items)]);
  const billNo = [...orders.map((o) => String(o.orderNumber)), ...b.pending.map((p) => p.ref)].join(', ');
  const createdAt = all.map((x) => x.createdAt).sort((x, y) => Date.parse(x) - Date.parse(y))[0];
  const discount = sum((x) => x.discount);
  const container = sum((x) => x.container);
  const tableNumber = b.tableNumber ?? anchor?.tableNumber;
  return {
    id: anchor?.id ?? `${PENDING_ORDER_PREFIX}${first.requestId}`,
    //orderId: anchor?.id ?? first.requestId,
    orderNumber: anchor?.orderNumber ?? 0,
    invoiceNumber: billNo,
    ...(b.outletId || anchor?.outlet ? { outletId: b.outletId ?? anchor?.outlet } : {}),
    customerName: anchor?.customerName ?? first?.customerName ?? '',
    ...((anchor?.customerPhone ?? first?.customerPhone) ? { customerPhone: anchor?.customerPhone ?? first?.customerPhone ?? undefined } : {}),
    items,
    subtotal: sum((x) => x.subtotal),
    tax: sum((x) => x.tax),
    ...(breakdown ? { taxBreakdown: breakdown } : {}),
    total: sum((x) => x.total),
    ...(container > 0 ? { containerCharge: container } : {}),
    ...(discount > 0 ? { discount } : {}),
    isComplimentary: all.every((x) => x.comp),
    orderType: anchor?.orderType ?? first.orderType,
    createdAt,
    ...(tableNumber != null && tableNumber !== '' ? { tableNumber } : {}),
    ...(b.tableFloor !== undefined ? { tableFloor: b.tableFloor } : anchor?.tableFloor !== undefined ? { tableFloor: anchor.tableFloor } : {}),
    ...((b.invoiceNumber ?? anchor?.invoiceNumber) ? { invoiceNumber: b.invoiceNumber ?? anchor?.invoiceNumber } : {}),
    ...(anchor?.specialNotes ? { specialNotes: anchor.specialNotes } : {}),
  };
}

/** Every order of a Dashboard tile: its orders in the database, then its queued ones ("pending:<request id>"). */
export function cardOrderIds(c: TableCard): string[] {
  const real = c.orderIds && c.orderIds.length > 0 ? c.orderIds : c.orderId ? [c.orderId] : [];
  return [...real, ...(c.pendingOrders ?? []).map((p) => `${PENDING_ORDER_PREFIX}${p.requestId}`)];
}

/** The Dashboard tile an order id belongs to (a real order or a queued one), preferring a running tile. */
export function findCardFor(cards: TableCard[], orderId: string): TableCard | undefined {
  const hits = cards.filter((c) => c.cardStatus !== 'available' && cardOrderIds(c).includes(orderId));
  return hits.find((c) => c.cardStatus === 'active') ?? hits[0];
}

/** The number a tile's bill prints: its invoice, else the temporary bill number of its queued orders. */
export function cardInvoice(c: TableCard): string | null {
  return c.invoiceNumber ?? c.pendingOrders?.find((p) => p.invoiceRef)?.invoiceRef ?? null;
}

/**
 * The money a tile shows (orderTotalAmount) without its queued orders: what
 * the saved copy of its orders adds up to when it is up to date.
 */
export function syncedTotal(c: TableCard): number {
  return r2((c.orderTotalAmount ?? 0) - (c.pendingOrders ?? []).reduce((n, p) => n + p.total, 0));
}

/** True when a saved copy of a bill's orders matches what the tile shows (nothing to read again). */
export function copyIsCurrent(copy: { orders: { total: number }[] } | null, ids: string[], total: number): boolean {
  if (!copy || copy.orders.length !== ids.length) return false;
  return Math.abs(r2(copy.orders.reduce((n, o) => n + o.total, 0)) - r2(total)) < 0.005;
}

/**
 * The bill's orders in the database with the edits, removes, discounts and cancels made offline applied
 * (docs/OFFLINE_EDITS.md): a bill printed offline shows what the guest was told. A cancelled order leaves
 * the bill; an edited one has its totals and tax lines as estimated from this computer's menu; the merged
 * dishes change by the difference each edited order made.
 */
export function withEditsOnBillOrders(b: BillOrders, edited: Map<string, EditedOrder>): BillOrders {
  if (edited.size === 0) return b;
  const live = (items: { menuItemId: string; quantity: number; isDeleted: boolean }[]) => {
    const m = new Map<string, number>();
    for (const it of items) if (!it.isDeleted) m.set(it.menuItemId, (m.get(it.menuItemId) ?? 0) + it.quantity);
    return m;
  };
  const change = new Map<string, number>();
  const orders: FoodOrder[] = [];
  for (const o of b.orders) {
    const e = edited.get(o.id);
    if (!e || !(e.changed || e.cancelled)) {
      orders.push(o);
      continue;
    }
    const before = live(e.originalItems);
    const after = e.cancelled ? new Map<string, number>() : live(e.items);
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      change.set(id, (change.get(id) ?? 0) + (after.get(id) ?? 0) - (before.get(id) ?? 0));
    }
    if (e.cancelled) continue;
    orders.push({
      ...o,
      subtotal: e.subtotal,
      tax: e.tax,
      total: e.total,
      containerCharge: e.containerCharge > 0 ? e.containerCharge : undefined,
      discount: e.discountAmount > 0 ? e.discountAmount : undefined,
      isComplimentary: e.discount?.mode === 'complimentary',
      ...(e.taxBreakdown ? { taxBreakdown: e.taxBreakdown } : {}),
    });
  }
  const items = b.items
    .map((it) => (it.menuItemId && change.has(it.menuItemId) ? { ...it, quantity: it.quantity + (change.get(it.menuItemId) ?? 0) } : it))
    .filter((it) => it.quantity > 0);
  return { orders, items };
}
