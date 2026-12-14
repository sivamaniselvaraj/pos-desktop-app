/**
 * offlineEditsCore.ts
 * ---------------------------------------------------------------------------
 * Edit, remove, cancel and discounts offline (docs/OFFLINE_EDITS.md).
 *
 * When the database cannot be reached, or the order is itself still in the
 * order queue, or earlier requests still wait, an edit of a quantity, a
 * removed dish, a cancel, a cancel all and a discount are saved in the order
 * queue as actions (orderActionsCore: editItem, deleteItem, cancelOrder,
 * cancelInvoice, discount) behind the orders they belong to, and sent in turn.
 * This file holds the rules, with no Electron or database import (tested with
 * npm run test:queue):
 *
 *  - checkEditorPin: the editor's PIN checked on this computer against the
 *    PIN hashes of the outlet's editors (5 wrong in 10 minutes lock it);
 *  - checkDiscount: the discount rules the database applies (allowed
 *    percentages, the cap on a fixed amount, complimentary permission);
 *  - applyEditsToPending: the waiting actions applied to the orders still in
 *    the queue (their lines, totals, cancelled);
 *  - applyEditsToBase: the same for orders already in the database (read from
 *    this computer's copy), with the totals estimated from this computer's menu
 *    and tax rates (the database works out the final ones);
 *  - withEditsOn...: the result applied to what the order details, Orders
 *    list, Dashboard, Takeaway tab and KDS board read.
 * ---------------------------------------------------------------------------
 */
import type { ActiveTakeawayOrder, InvoiceOrderView, OrderListFilter, OrderListPage, OrderListRow } from '../../shared/types';
import type { OrderDiscountInfo } from '../../shared/discountTypes';
import type { KotBoard } from '../../shared/types';
import type { TableCard } from '../../shared/types';
import type { EditorApprovalRecord, OfflineApproval } from '../../shared/offlineEditTypes';
import type { TaxBreakdownLine } from '../../shared/types';
import { PENDING_ORDER_PREFIX } from '../../shared/orderQueueTypes';
import { applyDiscount, computeTotals, type NewOrderDiscount, type PricedLine } from '../../shared/orderTotals';
import type { DiscountOptions } from '../../shared/discountTypes';
import {
  completedBy,
  pendingRequestId,
  type EditBase,
  type EditBaseItem,
  type CancelInvoiceAction,
  type CancelOrderAction,
  type DeleteItemAction,
  type DiscountAction,
  type EditItemAction,
  type OrderAction,
} from './orderActionsCore';
import type { PendingOrder } from './pendingOrdersCore';

const r2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

// ---------------------------------------------------------------------------
// Editor's PIN, checked on this computer

/** 5 wrong PINs in 10 minutes lock approvals on this computer (the database's own rule, docs/APPROVAL_PIN.md). */
export const PIN_MAX_FAILURES = 5;
export const PIN_WINDOW_MS = 10 * 60 * 1000;

export const NO_EDITORS_MESSAGE =
  "The editors' approval PINs are not saved on this computer yet. Connect to the internet once, signed in as a user who may edit orders, then try again.";

export type PinCompare = (pin: string, hash: string) => boolean;

export type PinCheck =
  | { ok: true; approval: OfflineApproval; failures: number[] }
  | { ok: false; error: string; failures: number[] };

/**
 * Checks an approval PIN against the editors' PIN hashes. Pure: `failures` is
 * the times of the earlier wrong PINs (the caller keeps them); the new list
 * comes back. A badly formed PIN or an empty editor list is not counted as a
 * wrong guess.
 */
export function checkEditorPin(
  pin: string,
  editors: EditorApprovalRecord[],
  compare: PinCompare,
  failures: number[],
  now: number,
): PinCheck {
  const recent = failures.filter((t) => now - t < PIN_WINDOW_MS);
  const typed = (pin ?? '').trim();
  if (!/^[0-9]{4,6}$/.test(typed)) return { ok: false, error: "Enter the editor's approval PIN (4 to 6 digits)", failures: recent };
  if (recent.length >= PIN_MAX_FAILURES) return { ok: false, error: 'Too many wrong PINs. Try again in a few minutes.', failures: recent };
  const usable = editors.filter((e) => e.pinHash);
  if (usable.length === 0) return { ok: false, error: NO_EDITORS_MESSAGE, failures: recent };
  for (const e of usable) {
    let match = false;
    try {
      match = compare(typed, e.pinHash);
    } catch {
      match = false;
    }
    if (match) return { ok: true, approval: { editorId: e.userId, editorName: e.name, pinHash: e.pinHash }, failures: [] };
  }
  return { ok: false, error: 'Wrong approval PIN', failures: [...recent, now] };
}

// ---------------------------------------------------------------------------
// Discount rules (the database's set_order_discount, checked here too)

/**
 * Whether a discount may be given, by the rules the database applies:
 * a percentage must be one the outlet allows, a fixed amount at most the
 * largest allowed percentage of the order's value before tax (with packaging),
 * complimentary needs its permission. Returns the message, or null when fine.
 * `orderValue` is the value before tax of the one order a fixed amount is given on.
 */
export function checkDiscount(
  d: { mode: DiscountAction['mode']; value?: number | null; reason?: string | null; orderCount: number; orderValue?: number },
  options: DiscountOptions,
): string | null {
  if (d.mode === 'none') return null;
  const reason = (d.reason ?? '').trim();
  if (reason.length < 1 || reason.length > 200) return 'Enter a reason (up to 200 characters).';
  if (d.mode === 'complimentary') return options.canComplimentary ? null : 'Not allowed to mark orders complimentary.';
  if (options.percents.length === 0) return 'No discount percentages are saved on this computer for this outlet.';
  const v = Number(d.value);
  if (d.mode === 'percent') {
    return options.percents.some((p) => Math.abs(p - v) < 1e-9)
      ? null
      : `Choose one of the allowed discounts: ${options.percents.map((p) => `${p}%`).join(', ')}.`;
  }
  if (!(v > 0)) return 'A discount amount must be more than 0.';
  if (d.orderCount > 1) return 'A fixed amount can only be given on one order. Use a percentage for several orders.';
  if (d.orderValue !== undefined) {
    const cap = r2((d.orderValue * options.maxPercent) / 100);
    if (v > cap) return `A discount of ${v} is more than the ${cap} allowed (${options.maxPercent}% of the order value of ${r2(d.orderValue)}).`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Which orders the waiting actions touch

/** The real order ids and invoice numbers the waiting edit actions touch (queued orders, "pending:...", are handled by the queue's own list). */
export function touchedBy(actions: OrderAction[]): { orderIds: Set<string>; invoices: Set<string> } {
  const orderIds = new Set<string>();
  const invoices = new Set<string>();
  const add = (id: string) => {
    if (!id.startsWith(PENDING_ORDER_PREFIX)) orderIds.add(id);
  };
  for (const a of actions) {
    if (a.op === 'editItem' || a.op === 'deleteItem' || a.op === 'cancelOrder') add(a.orderId);
    else if (a.op === 'discount') a.orderIds.forEach(add);
    else if (a.op === 'cancelInvoice') {
      a.orderIds.forEach(add);
      if (a.invoiceNumber && !a.invoiceNumber.startsWith('off-')) invoices.add(a.invoiceNumber);
    }
  }
  return { orderIds, invoices };
}

type EditActions = EditItemAction | DeleteItemAction | CancelOrderAction | CancelInvoiceAction | DiscountAction;

export function editActions(actions: OrderAction[]): EditActions[] {
  return actions.filter(
    (a): a is EditActions => a.op === 'editItem' || a.op === 'deleteItem' || a.op === 'cancelOrder' || a.op === 'cancelInvoice' || a.op === 'discount',
  );
}

/** The discount an order has now: none, or a mode and value. */
export type DiscountSpec = NewOrderDiscount | null;

/** Totals of lines with a discount, the way the database works them out (orderTotals.applyDiscount). */
export function priceLines(
  lines: PricedLine[],
  includeContainer: boolean,
  discount: DiscountSpec,
): { subtotal: number; tax: number; containerCharge: number; discountAmount: number; total: number } {
  const t = applyDiscount(computeTotals(lines, includeContainer), discount);
  return { subtotal: t.subtotal, tax: t.tax, containerCharge: t.containerCharge, discountAmount: t.discount, total: t.total };
}

function specOf(a: DiscountAction): DiscountSpec {
  if (a.mode === 'none') return null;
  if (a.mode === 'complimentary') return { mode: 'complimentary' };
  return { mode: a.mode, value: Number(a.value) };
}

// ---------------------------------------------------------------------------
// Orders still in the queue

/** Prices a queued order's lines (the menu and tax rates on this computer): totals for items, a discount and the order type. */
export type PendingReprice = (
  items: { menuItemId: string; quantity: number; unitPrice?: number }[],
  orderType: 'dine_in' | 'pickup' | 'takeaway',
  discount: DiscountSpec,
  /** The totals it had, for when nothing can be priced (no tax rates saved on this computer). */
  was: { subtotal: number; tax: number; containerCharge: number; discountAmount: number; total: number },
) => { subtotal: number; tax: number; containerCharge: number; discountAmount: number; total: number };

/** The line a queued order's dish has in the request, for ids that stay the same when a line is removed. */
export function lineOf(it: { line?: number }, index: number): number {
  return it.line ?? index;
}

/** Marks each line of a queued order with its place in the request (and which of the same dish it is), before edits remove some. */
export function withLineMarks(p: PendingOrder): PendingOrder {
  if (p.items.every((i) => i.line !== undefined)) return p;
  const seen = new Map<string, number>();
  return {
    ...p,
    items: p.items.map((it, i) => {
      const nth = seen.get(it.menuItemId) ?? 0;
      seen.set(it.menuItemId, nth + 1);
      return { ...it, line: it.line ?? i, nth: it.nth ?? nth };
    }),
  };
}

/** The discount a queued order was placed with: an amount (the totals it showed), or complimentary. */
function originalDiscount(p: PendingOrder): DiscountSpec {
  if (!(p.discountAmount > 0)) return null;
  return p.total === 0 ? { mode: 'complimentary' } : { mode: 'amount', value: p.discountAmount };
}

/**
 * The waiting edits applied to the queued orders: a changed quantity, removed
 * lines (the others keep their `line`, so their ids stay), a discount, a
 * cancel. Totals are estimated again (`reprice`) when an edit or a discount
 * changed something. A cancelled order stays in the list with `cancelled`.
 */
export function applyEditsToPending(pending: PendingOrder[], actions: OrderAction[], reprice: PendingReprice): PendingOrder[] {
  const edits = editActions(actions);
  if (edits.length === 0) return pending;
  return pending.map((p0) => {
    const id = `${PENDING_ORDER_PREFIX}${p0.requestId}`;
    const mine = edits.filter((a) => {
      if (a.op === 'editItem' || a.op === 'deleteItem' || a.op === 'cancelOrder') return a.orderId === id;
      if (a.op === 'discount') return a.orderIds.includes(id);
      return a.orderIds.includes(id) || (!!a.invoiceNumber && a.invoiceNumber === p0.invoiceRef);
    });
    if (mine.length === 0) return p0;
    let p = withLineMarks(p0);
    let items = p.items;
    let discount: DiscountSpec = originalDiscount(p);
    let changed = false;
    let cancelled = false;
    for (const a of mine) {
      if (a.op === 'editItem') {
        items = items.map((it, i) => (`${id}:${lineOf(it, i)}` === a.orderItemId ? { ...it, quantity: a.quantity } : it));
        changed = true;
      } else if (a.op === 'deleteItem') {
        items = items.filter((it, i) => `${id}:${lineOf(it, i)}` !== a.orderItemId);
        changed = true;
      } else if (a.op === 'discount') {
        discount = specOf(a);
        changed = true;
      } else {
        cancelled = true;
      }
    }
    p = { ...p, items };
    if (changed) {
      const t = reprice(items, p.orderType, discount, p);
      p = { ...p, subtotal: t.subtotal, tax: t.tax, containerCharge: t.containerCharge, discountAmount: t.discountAmount, total: t.total };
    }
    return cancelled ? { ...p, cancelled: true } : p;
  });
}

/** Queued orders that were not cancelled (what the Dashboard, Takeaway tab, KDS board and bills show). */
export function liveOnly(pending: PendingOrder[]): PendingOrder[] {
  return pending.some((p) => p.cancelled) ? pending.filter((p) => !p.cancelled) : pending;
}

// ---------------------------------------------------------------------------
// Orders already in the database (this computer's copy)

/** Prices one line of a synced order: this computer's menu for its tax and packaging, the line's own price. */
export type LinePricer = (menuItemId: string, unitPrice: number, quantity: number) => PricedLine | null;

export type { EditBase, EditBaseItem };

/** An order with the waiting edits applied. */
export interface EditedOrder extends EditBase {
  /** The lines as they were before the first waiting edit. */
  originalItems: EditBaseItem[];
  /** Tax per rate after an edit (an estimate); undefined when nothing changed. */
  taxBreakdown?: TaxBreakdownLine[];
  /** An edit, remove or discount changed it (its totals are estimates). */
  changed: boolean;
  /** A waiting cancel or cancel all covers it. */
  cancelled: boolean;
  /** The new total minus the one it had (estimates both). For a cancelled order: minus the whole total. */
  totalDelta: number;
  subtotalDelta: number;
  taxDelta: number;
  containerDelta: number;
  discountDelta: number;
}

/** The discount an order has, as the totals maths takes it. */
function specOfInfo(d: OrderDiscountInfo | null, amount: number): DiscountSpec {
  if (d) return d.mode === 'complimentary' ? { mode: 'complimentary' } : { mode: d.mode, value: Number(d.value ?? d.amount) };
  return amount > 0 ? { mode: 'amount', value: amount } : null;
}

/**
 * The estimated totals of an order's lines with its discount (this computer's menu and tax rates), as
 * saved with an edit's base and worked out again after the edit. Lines no longer on the menu are priced
 * at the default tax rate (LinePricer).
 */
export function estimateOrder(
  items: EditBaseItem[],
  includeContainer: boolean,
  discount: DiscountSpec,
  price: LinePricer,
): ReturnType<typeof priceLines> & { breakdown: TaxBreakdownLine[] } {
  const lines: PricedLine[] = [];
  for (const it of items) {
    if (it.isDeleted) continue;
    const l = price(it.menuItemId, it.unitPrice, it.quantity);
    if (l) lines.push(l);
  }
  const t = applyDiscount(computeTotals(lines, includeContainer), discount);
  return { subtotal: t.subtotal, tax: t.tax, containerCharge: t.containerCharge, discountAmount: t.discount, total: t.total, breakdown: t.breakdown };
}

/**
 * The orders the waiting actions touch, as they were before the first edit: the first action that carries an
 * order's base has it (later ones are made on top of it).
 */
export function collectBases(actions: OrderAction[]): Map<string, EditBase> {
  const out = new Map<string, EditBase>();
  for (const a of editActions(actions)) {
    for (const b of a.bases ?? []) if (!out.has(b.orderId)) out.set(b.orderId, b);
  }
  return out;
}

/**
 * Applies the waiting edit actions to one order of the database, in the order
 * they were made. Totals are estimated again when something changed: lines at
 * their own prices with this computer's tax rates, then the discount. An order
 * the actions do not touch comes back unchanged.
 */
export function applyEditsToBase(base: EditBase, actions: OrderAction[], price: LinePricer): EditedOrder {
  let items = base.items;
  let discount = base.discount;
  let spec: DiscountSpec | undefined; // undefined: the discount is as it was
  let changed = false;
  let cancelled = false;
  for (const a of editActions(actions)) {
    if (a.op === 'editItem' && a.orderId === base.orderId) {
      items = items.map((it) => (it.orderItemId === a.orderItemId ? { ...it, quantity: a.quantity, editedAt: a.at } : it));
      changed = true;
    } else if (a.op === 'deleteItem' && a.orderId === base.orderId) {
      items = items.map((it) => (it.orderItemId === a.orderItemId ? { ...it, isDeleted: true, editedAt: a.at } : it));
      changed = true;
    } else if (a.op === 'discount' && a.orderIds.includes(base.orderId)) {
      spec = specOf(a);
      discount =
        a.mode === 'none'
          ? null
          : {
              orderId: base.orderId,
              orderNumber: base.orderNumber,
              mode: a.mode,
              value: a.mode === 'complimentary' ? null : Number(a.value),
              amount: 0, // set below, once the totals are worked out
              reason: a.reason ?? '',
              byName: a.byName ?? '',
              at: a.at,
            };
      changed = true;
    } else if (a.op === 'cancelOrder' && a.orderId === base.orderId) {
      cancelled = true;
    } else if (a.op === 'cancelInvoice' && (a.orderIds.includes(base.orderId) || (!!a.invoiceNumber && a.invoiceNumber === base.invoiceNumber))) {
      cancelled = true;
    }
  }
  const none = { changed: false, cancelled: false, totalDelta: 0, subtotalDelta: 0, taxDelta: 0, containerDelta: 0, discountDelta: 0 };
  if (!changed && !cancelled) return { ...base, originalItems: base.items, ...none };
  let t = { subtotal: base.subtotal, tax: base.tax, containerCharge: base.containerCharge, discountAmount: base.discountAmount, total: base.total };
  let breakdown: TaxBreakdownLine[] | undefined;
  if (changed) {
    const e = estimateOrder(items, base.includeContainer, spec !== undefined ? spec : specOfInfo(base.discount, base.discountAmount), price);
    t = { subtotal: e.subtotal, tax: e.tax, containerCharge: e.containerCharge, discountAmount: e.discountAmount, total: e.total };
    breakdown = e.breakdown;
    if (discount) discount = { ...discount, amount: t.discountAmount };
  }
  return {
    ...base,
    items,
    originalItems: base.items,
    discount,
    ...t,
    ...(breakdown ? { taxBreakdown: breakdown } : {}),
    changed,
    cancelled,
    totalDelta: r2((cancelled ? 0 : t.total) - base.total),
    subtotalDelta: r2((cancelled ? 0 : t.subtotal) - base.subtotal),
    taxDelta: r2((cancelled ? 0 : t.tax) - base.tax),
    containerDelta: r2((cancelled ? 0 : t.containerCharge) - base.containerCharge),
    discountDelta: r2((cancelled ? 0 : t.discountAmount) - base.discountAmount),
  };
}

/** Every order the waiting actions touch, with them applied (keyed by order id); orders nothing changed are left out. */
export function editedOrdersFrom(actions: OrderAction[], price: LinePricer): Map<string, EditedOrder> {
  const out = new Map<string, EditedOrder>();
  for (const base of collectBases(actions).values()) {
    const e = applyEditsToBase(base, actions, price);
    if (e.changed || e.cancelled) out.set(e.orderId, e);
  }
  return out;
}

// ---------------------------------------------------------------------------
// On the screens

/**
 * The order details modal: edited lines, removed lines, discounts, cancelled
 * rounds, and rounds completed offline (so the modal does not offer edits the
 * database would refuse). Items of queued orders are shown by the queue's own
 * list, which already has their edits.
 */
export function withEditsOnView(
  view: InvoiceOrderView,
  edited: Map<string, EditedOrder>,
  actions: OrderAction[],
  invoiceNumber?: string,
): InvoiceOrderView {
  const done = completedBy(actions);
  const completedHere = (o: { id: string }) => done.orderIds.has(o.id) || (!!invoiceNumber && done.invoices.has(invoiceNumber));
  if (edited.size === 0 && !view.orders.some(completedHere)) return view;
  const orders = view.orders.map((o) => {
    if (edited.get(o.id)?.cancelled) return { ...o, status: 'cancelled' };
    return (o.status ?? 'open') === 'open' && completedHere(o) ? { ...o, status: 'completed' } : o;
  });
  const items = view.items.map((it) => {
    const e = it.orderId ? edited.get(it.orderId) : undefined;
    const x = e?.items.find((i) => i.orderItemId === it.orderItemId);
    if (!e || !x || e.cancelled) return it;
    if (x.quantity === it.quantity && x.isDeleted === it.isDeleted) return it;
    return {
      ...it,
      quantity: x.quantity,
      totalPrice: r2(x.unitPrice * x.quantity),
      isDeleted: x.isDeleted,
      ...(x.editedAt ? { editedAt: x.editedAt } : {}),
    };
  });
  const changedIds = new Set([...edited.values()].filter((e) => e.changed).map((e) => e.orderId));
  const discounts = [
    ...(view.discounts ?? []).filter((d) => !changedIds.has(d.orderId)),
    ...[...edited.values()].filter((e) => e.changed && e.discount && e.orderId && view.orders.some((o) => o.id === e.orderId)).map((e) => e.discount as OrderDiscountInfo),
  ];
  return { ...view, orders, items, discounts };
}

/** One Orders list or Takeaway row with the edits of its orders applied; null when every order on it is cancelled. */
function editRow<T extends OrderListRow>(row: T, edited: EditedOrder[]): T | null {
  const mine = edited.filter((e) => e.orderId === row.orderId || (!!row.invoiceNumber && e.invoiceNumber === row.invoiceNumber));
  if (mine.length === 0) return row;
  const sum = (f: (e: EditedOrder) => number) => mine.reduce((n, e) => n + f(e), 0);
  const cancelledNow = mine.filter((e) => e.cancelled).length;
  const cancelledCount = row.cancelledCount + cancelledNow;
  if (cancelledCount >= row.orderCount && row.orderCount > 0 && !row.pendingSync) {
    return { ...row, status: 'cancelled', cancelledCount };
  }
  return {
    ...row,
    subtotalAmount: Math.max(0, r2(row.subtotalAmount + sum((e) => e.subtotalDelta))),
    taxAmount: Math.max(0, r2(row.taxAmount + sum((e) => e.taxDelta))),
    containerChargeAmount: Math.max(0, r2(row.containerChargeAmount + sum((e) => e.containerDelta))),
    discountAmount: Math.max(0, r2(row.discountAmount + sum((e) => e.discountDelta))),
    totalAmount: Math.max(0, r2(row.totalAmount + sum((e) => e.totalDelta))),
    cancelledCount,
  };
}

/** Orders list page: totals of edited bills, bills cancelled offline (they leave Active). */
export function withEditsOnRows(page: OrderListPage, edited: Map<string, EditedOrder>, filter: OrderListFilter): OrderListPage {
  if (edited.size === 0) return page;
  const list = [...edited.values()].filter((e) => e.changed || e.cancelled);
  if (list.length === 0) return page;
  let removed = 0;
  const rows: OrderListRow[] = [];
  for (const r of page.rows) {
    const out = r.pendingSync ? r : editRow(r, list);
    if (out && out.status === 'cancelled' && r.status !== 'cancelled' && filter.status === 'active') {
      removed += 1;
      continue;
    }
    rows.push(out ?? r);
  }
  return { rows, totalRows: Math.max(0, page.totalRows - removed) };
}

/** Takeaway tab: totals of edited orders; an order cancelled offline leaves it. */
export function withEditsOnTakeaway(orders: ActiveTakeawayOrder[], edited: Map<string, EditedOrder>): ActiveTakeawayOrder[] {
  const list = [...edited.values()].filter((e) => e.changed || e.cancelled);
  if (list.length === 0) return orders;
  const out: ActiveTakeawayOrder[] = [];
  for (const o of orders) {
    if (o.pendingSync) {
      out.push(o);
      continue;
    }
    const row = editRow(o, list);
    if (row && row.status !== 'cancelled') out.push(row);
  }
  return out;
}

/**
 * Dashboard tiles: edited bills show their new total; a bill whose orders were all
 * cancelled offline leaves the Dashboard (and its table shows free when it was the
 * table's last bill). A queued round joined to the bill is a queued order's own mark.
 */
export function withEditsOnTables(cards: TableCard[], edited: Map<string, EditedOrder>): TableCard[] {
  const list = [...edited.values()].filter((e) => e.changed || e.cancelled);
  if (list.length === 0) return cards;
  const out: TableCard[] = [];
  const gone = new Set<TableCard>();
  const adjusted = cards.map((c) => {
    const ids = c.orderIds ?? [];
    const mine = list.filter((e) => ids.includes(e.orderId));
    if (mine.length === 0) return c;
    const cancelledIds = new Set(mine.filter((e) => e.cancelled).map((e) => e.orderId));
    const delta = mine.reduce((n, e) => n + e.totalDelta, 0);
    const discount = mine.reduce((n, e) => n + e.discountDelta, 0);
    const keep = ids.map((id, i) => ({ id, n: c.orderNumbers?.[i] })).filter((x) => !cancelledIds.has(x.id));
    const next: TableCard = {
      ...c,
      orderIds: keep.map((x) => x.id),
      ...(c.orderNumbers ? { orderNumbers: keep.map((x) => x.n).filter((n): n is number => n !== undefined) } : {}),
      ...(keep.length > 0 ? { orderId: keep[0].id } : {}),
      orderTotalAmount: Math.max(0, r2((c.orderTotalAmount ?? 0) + delta)),
      ...(c.orderDiscountAmount !== undefined ? { orderDiscountAmount: Math.max(0, r2(c.orderDiscountAmount + discount)) } : {}),
    };
    if (keep.length === 0 && (c.pendingOrders ?? []).length === 0) gone.add(next);
    return next;
  });
  for (const c of adjusted) {
    if (!gone.has(c)) {
      out.push(c);
      continue;
    }
    if (adjusted.some((x) => x.tableId === c.tableId && x !== c && !gone.has(x))) continue;
    if (out.some((x) => x.tableId === c.tableId)) continue;
    out.push({
      tableId: c.tableId,
      tableNumber: c.tableNumber,
      //manualStatus: c.manualStatus,
      cardStatus: 'available',
      paymentRecorded: false,
      ...(c.floor !== undefined ? { floor: c.floor } : {}),
      ...(c.capacity !== undefined ? { capacity: c.capacity } : {}),
      ...(c.managedStatus !== undefined ? { managedStatus: c.managedStatus } : {}),
      ...(c.isActive !== undefined ? { isActive: c.isActive } : {}),
      tableState: ''
    });
  }
  return out;
}

/** KDS board: cards of orders cancelled offline go, removed dishes show as removed. (Queued orders' cards are built from the queue, which has their edits.) */
export function withEditsOnBoard(board: KotBoard, actions: OrderAction[]): KotBoard {
  const edits = editActions(actions);
  if (edits.length === 0) return board;
  const cancelled = new Set<string>();
  const removed = new Set<string>();
  for (const a of edits) {
    if (a.op === 'cancelOrder') cancelled.add(a.orderId);
    else if (a.op === 'cancelInvoice') a.orderIds.forEach((id) => cancelled.add(id));
    else if (a.op === 'deleteItem') removed.add(a.orderItemId);
  }
  if (cancelled.size === 0 && removed.size === 0) return board;
  const kots = board.kots
    .filter((k) => !cancelled.has(k.orderId))
    .map((k) => (k.items.some((i) => removed.has(i.id)) ? { ...k, items: k.items.map((i) => (removed.has(i.id) ? { ...i, isDeleted: true } : i)) } : k));
  return { ...board, kots };
}

/** Whether a waiting action already completed, billed or paid this order: edits and discounts need it open, as the database does. */
export function lockedByActions(orderId: string, invoiceNumber: string | null | undefined, actions: OrderAction[]): 'completed' | 'paid' | null {
  for (const a of actions) {
    if (a.op === 'payment' && (a.orderId === orderId || a.orderIds.includes(orderId))) return 'paid';
  }
  const done = completedBy(actions);
  if (done.orderIds.has(orderId) || (!!invoiceNumber && done.invoices.has(invoiceNumber))) return 'completed';
  return null;
}

/** Request id of a queued order's id, re-exported for the callers that build edit actions. */
export { pendingRequestId };
