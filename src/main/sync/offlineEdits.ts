/**
 * offlineEdits.ts
 * ---------------------------------------------------------------------------
 * Edit, remove, cancel and discounts without the database (docs/OFFLINE_EDITS.md).
 * The rules are in offlineEditsCore.ts; this file connects them to the app.
 *
 * Each change is made here when this computer is offline, when the order is
 * itself still in the order queue, or when anything is still waiting in the
 * queue (it must go behind it). Otherwise it goes straight to the database as
 * before, and is made here after all if the connection drops during the call.
 *
 * Made here, a change is:
 *  1. checked against what this computer knows (the order is open, the dish
 *     is still there and is not the last one, a discount is within the cap);
 *  2. for an edit, remove or cancel, approved with the editor's PIN, checked
 *     here against the PIN hashes of the outlet's editors (offlineEditsCore.checkEditorPin);
 *  3. saved in the order queue as an action (with the order as it was, so the
 *     screens can show it), and sent in turn once the orders it belongs to are placed.
 * ---------------------------------------------------------------------------
 */
import bcrypt from 'bcryptjs';
import { db } from '../data';
import { listPendingOrders } from './orderQueue';
import { classifyOrderError } from './orderQueueCore';
import { mustQueue, queueAction, queuedActions, rowInfoOf, titleOf } from './orderActions';
import {
  actionLabel,
  isEditAction,
  pendingItemRefs,
  pendingRequestId,
  type CancelInvoiceAction,
  type CancelOrderAction,
  type DeleteItemAction,
  type DiscountAction,
  type EditBase,
  type EditBaseItem,
  type EditItemAction,
  type OrderAction,
} from './orderActionsCore';
import {
  checkDiscount,
  checkEditorPin,
  collectBases,
  editedOrdersFrom,
  estimateOrder,
  lineOf,
  lockedByActions,
  type EditedOrder,
  type LinePricer,
  type PinCompare,
} from './offlineEditsCore';
import { pricedLineAt, taxRatesForEstimates } from '../orderPricing';
import { PENDING_ORDER_PREFIX } from '../../shared/orderQueueTypes';
import type { EditorApproval, InvoiceOrderView, OrderDiscountInfo, SetOrderDiscountPayload } from '../../shared/types';
import type { EditOrderItemPayload } from '../../shared/types';
import type { EditorApprovalRecord, OfflineApproval } from '../../shared/offlineEditTypes';

// ---------------------------------------------------------------------------
// The editor's PIN, checked here

const compare: PinCompare = (pin, hash) => bcrypt.compareSync(pin, hash);
let pinFailures: number[] = [];

/** Forgets the wrong PINs counted so far (tests; a sign-in does not reset them). */
export function resetPinFailures(): void {
  pinFailures = [];
}

/**
 * Checks an approval PIN on this computer against the outlet's editors' PIN hashes (read through the offline copy:
 * from the database while online, from the saved copy while offline). Throws the message to show ("Wrong approval PIN").
 */
export async function approveHere(approval: EditorApproval | undefined, editors?: EditorApprovalRecord[]): Promise<OfflineApproval> {
  let list = editors ?? [];
  if (!editors) {
    try {
      list = await db.orderAdmin.listEditorApprovals();
    } catch {
      list = []; // never saved on this computer yet: checkEditorPin says so
    }
  }
  const r = checkEditorPin(approval?.pin ?? '', list, compare, pinFailures, Date.now());
  pinFailures = r.failures;
  if (!r.ok) throw new Error(r.error);
  return r.approval;
}

// ---------------------------------------------------------------------------
// What the order details showed, to make an edit from

interface OrderNote {
  orderId: string;
  orderNumber: number;
  invoiceNumber: string | undefined;
  status: string;
  items: EditBaseItem[];
  discount: OrderDiscountInfo | null;
}

const orderNotes = new Map<string, OrderNote>();
const itemOrder = new Map<string, string>();

/** Reads one bill's order details (ordersListManager registers it), to note its orders when an edit is made without them. */
let loadView: ((invoiceNumber: string) => Promise<unknown>) | null = null;
export function registerViewLoader(fn: (invoiceNumber: string) => Promise<unknown>): void {
  loadView = fn;
}

/**
 * Remembers the orders and lines of a bill the order details just showed (with the waiting edits already on them),
 * so an edit knows its order, whether the dish is the last one and how the order was. Orders still in the queue are
 * known from the queue itself.
 */
export function noteViewForEdits(invoiceNumber: string, view: InvoiceOrderView): void {
  for (const o of view.orders) {
    if (o.pendingRef || o.id.startsWith(PENDING_ORDER_PREFIX)) continue;
    const items: EditBaseItem[] = view.items
      .filter((i) => i.orderId === o.id)
      .map((i) => ({
        orderItemId: i.orderItemId,
        menuItemId: i.menuItemId,
        name: i.name,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        isDeleted: i.isDeleted,
        ...(i.note ? { note: i.note } : {}),
        ...(i.editedAt ? { editedAt: i.editedAt } : {}),
      }));
    orderNotes.set(o.id, {
      orderId: o.id,
      orderNumber: o.orderNumber,
      invoiceNumber: invoiceNumber.startsWith('off-') ? undefined : invoiceNumber,
      status: o.status ?? 'open',
      items,
      discount: (view.discounts ?? []).find((d) => d.orderId === o.id) ?? null,
    });
    for (const i of items) itemOrder.set(i.orderItemId, o.id);
  }
}

/** The note of a real order; when it is unknown, the bill is read (the screens already did, so it is in the copy) to note it. */
async function noteOf(orderId: string): Promise<OrderNote | undefined> {
  const have = orderNotes.get(orderId);
  if (have) return have;
  const invoice = rowInfoOf(orderId).invoiceNumber;
  if (invoice && loadView) {
    try {
      await loadView(invoice);
    } catch {
      // not readable: the change is still queued, the screens just do not preview it
    }
  }
  return orderNotes.get(orderId);
}

// ---------------------------------------------------------------------------
// Prices and the screens

/** Prices a line of an order in the database: this computer's copy of the tax rates, else the last ones read (taxRatesForEstimates). */
async function linePricer(): Promise<LinePricer | null> {
  const rates = await taxRatesForEstimates();
  return rates ? (menuItemId, unitPrice, quantity) => pricedLineAt(menuItemId, unitPrice, quantity, rates) : null;
}

const NONE = new Map<string, EditedOrder>();
let memo: { key: string; at: number; value: Map<string, EditedOrder> } | null = null;

/**
 * The orders of the database that waiting edits touch, with them applied (offlineEditsCore.editedOrdersFrom):
 * what the order details, Orders list, Dashboard, Takeaway tab, KDS board and offline bills show until they are sent.
 * Empty (and no work) when nothing waits.
 */
export async function editedOrders(): Promise<Map<string, EditedOrder>> {
  const actions = queuedActions();
  if (!actions.some(isEditAction)) return NONE;
  const key = JSON.stringify(actions.filter(isEditAction).map((a) => [a.op, (a as { at: string }).at]));
  if (memo && memo.key === key && Date.now() - memo.at < 2_000) return memo.value;
  const price = await linePricer();
  const value = price ? editedOrdersFrom(actions, price) : NONE;
  memo = { key, at: Date.now(), value };
  return value;
}

// ---------------------------------------------------------------------------
// Making a change

const NOT_EDITABLE = 'Not authorized, item not found, or the order is not editable in its current status.';
const ONLY_ITEM = 'This is the only item in the order. Cancel the order instead of removing its last item.';

/** Whether the change is made here: the order is queued, or this computer is offline, or something waits ahead of it. */
function madeHere(orderIds: string[]): boolean {
  return orderIds.some((id) => pendingRequestId(id) !== null) || mustQueue(null);
}

/**
 * Runs `direct`; if the connection drops during it, or the change must be made here, `here` instead. A refusal is an error as before.
 * `justPlaced`: the order was placed by the order queue's send that is still running (New order's discount, 2026-12-15).
 * That send keeps the queue busy, which would always queue the change; the order is in the database and nothing of
 * it waits in the queue, so it goes straight there (queued only if the connection drops), before its bill prints.
 */
async function directOrHere(orderIds: string[], direct: () => Promise<void>, here: () => Promise<void>, justPlaced = false): Promise<void> {
  if (!justPlaced && madeHere(orderIds)) return here();
  try {
    await direct();
  } catch (err) {
    if (classifyOrderError(err) !== 'retry') throw err;
    await here(); // the connection dropped: keep it for later
  }
}

function pendingParts(id: string): { request: string; line: number } | null {
  const rest = pendingRequestId(id);
  if (rest === null) return null;
  const at = rest.lastIndexOf(':');
  if (at < 0) return { request: rest, line: -1 };
  return { request: rest.slice(0, at), line: Number(rest.slice(at + 1)) };
}

function title(orderId: string, invoice?: string): string {
  const t = titleOf(orderId);
  return t === 'order' && invoice ? `invoice ${invoice}` : t;
}

/** Why an order cannot be changed any more, from what this computer knows; null when it can. */
function refusal(orderId: string, invoice: string | undefined, status: string, cancelled: boolean, forCancel = false): string | null {
  if (cancelled || status === 'cancelled') return 'This order is already cancelled.';
  const locked = lockedByActions(orderId, invoice, queuedActions());
  if (locked === 'paid') return 'Payment is already recorded for this order, so it cannot be changed.';
  // A bill that is only printed (completed) can still be cancelled, as the database allows; edits need an open order.
  if (!forCancel && (status == 'completed' || locked)) return NOT_EDITABLE;
  return null;
}

interface ItemInfo {
  orderId: string;
  invoiceNumber?: string;
  name: string;
  liveLines: number;
  pendingItem?: ReturnType<typeof pendingItemRefs>[number];
  status: string;
  cancelled: boolean;
}

async function lookupItem(orderItemId: string): Promise<ItemInfo | null> {
  const parts = pendingParts(orderItemId);
  if (parts) {
    const p = (await listPendingOrders({ includeCancelled: true })).find((x) => x.requestId === parts.request);
    const it = p?.items.find((x, i) => lineOf(x, i) === parts.line);
    if (!p || !it) return null;
    const orderId = `${PENDING_ORDER_PREFIX}${p.requestId}`;
    return {
      orderId,
      ...(p.invoiceRef ? { invoiceNumber: p.invoiceRef } : {}),
      name: it.name,
      liveLines: p.items.length,
      pendingItem: pendingItemRefs(orderId, p.items).find((r) => r.id === orderItemId),
      status: 'open',
      cancelled: p.cancelled === true,
    };
  }
  const orderId = itemOrder.get(orderItemId);
  const n = orderId ? orderNotes.get(orderId) : undefined;
  if (!orderId || !n) return null;
  const it = n.items.find((x) => x.orderItemId === orderItemId);
  if (!it || it.isDeleted) return null;
  return {
    orderId,
    ...(n.invoiceNumber ? { invoiceNumber: n.invoiceNumber } : {}),
    name: it.name,
    liveLines: n.items.filter((x) => !x.isDeleted).length,
    status: n.status,
    cancelled: false,
  };
}

/**
 * The orders of a change as they were before it, for the screens: those not yet in a waiting action (the first
 * action on an order carries its base), and not queued orders (the queue has them).
 */
async function basesFor(orderIds: string[]): Promise<EditBase[]> {
  const known = collectBases(queuedActions());
  const price = await linePricer();
  const out: EditBase[] = [];
  for (const id of orderIds) {
    if (pendingRequestId(id) !== null || known.has(id)) continue;
    const n = await noteOf(id);
    if (!n || !price) continue;
    const includeContainer = (rowInfoOf(id).orderType ?? 'dine-in') === 'pickup';
    const spec = n.discount
      ? n.discount.mode === 'complimentary'
        ? ({ mode: 'complimentary' } as const)
        : ({ mode: n.discount.mode, value: Number(n.discount.value ?? n.discount.amount) } as const)
      : null;
    const t = estimateOrder(n.items, includeContainer, spec, price);
    out.push({
      orderId: id,
      orderNumber: n.orderNumber,
      ...(n.invoiceNumber ? { invoiceNumber: n.invoiceNumber } : {}),
      includeContainer,
      items: n.items,
      discount: n.discount,
      subtotal: t.subtotal,
      tax: t.tax,
      containerCharge: t.containerCharge,
      discountAmount: t.discountAmount,
      total: t.total,
    });
  }
  return out;
}

function queueEdit(action: OrderAction, what: string): void {
  queueAction(action, actionLabel(action, what));
}

const withBases = (bases: EditBase[]) => (bases.length > 0 ? { bases } : {});

export async function editItemOrQueue(p: EditOrderItemPayload, direct: () => Promise<void>): Promise<void> {
  const info = await lookupItem(p.orderItemId);
  const ids = info ? [info.orderId] : [];
  const here = async () => {
    if (!info) throw new Error('This dish is not saved on this computer. Open the order again, then repeat the change.');
    if (!Number.isInteger(p.quantity) || p.quantity < 1) throw new Error('Enter a quantity of 1 or more.');
    const why = refusal(info.orderId, info.invoiceNumber, info.status, info.cancelled);
    if (why) throw new Error(why);
    const approval = await approveHere(p.approval);
    const action: EditItemAction = {
      op: 'editItem',
      orderId: info.orderId,
      orderItemId: p.orderItemId,
      quantity: p.quantity,
      reason: p.reason,
      approval,
      at: new Date().toISOString(),
      ...(info.pendingItem ? { pendingItem: info.pendingItem } : {}),
      itemName: info.name,
      ...withBases(await basesFor([info.orderId])),
    };
    queueEdit(action, title(info.orderId, info.invoiceNumber));
  };
  return directOrHere(ids, direct, here);
}

export async function deleteItemOrQueue(orderItemId: string, reason: string, approval: EditorApproval, direct: () => Promise<void>): Promise<void> {
  const info = await lookupItem(orderItemId);
  const ids = info ? [info.orderId] : [];
  const here = async () => {
    if (!info) throw new Error('This dish is not saved on this computer. Open the order again, then repeat the change.');
    const why = refusal(info.orderId, info.invoiceNumber, info.status, info.cancelled);
    if (why) throw new Error(why);
    if (info.liveLines <= 1) throw new Error(ONLY_ITEM);
    const approved = await approveHere(approval);
    const action: DeleteItemAction = {
      op: 'deleteItem',
      orderId: info.orderId,
      orderItemId,
      reason,
      approval: approved,
      at: new Date().toISOString(),
      ...(info.pendingItem ? { pendingItem: info.pendingItem } : {}),
      itemName: info.name,
      ...withBases(await basesFor([info.orderId])),
    };
    queueEdit(action, title(info.orderId, info.invoiceNumber));
  };
  return directOrHere(ids, direct, here);
}

export async function cancelOrderOrQueue(orderId: string, reason: string, approval: EditorApproval, direct: () => Promise<void>): Promise<void> {
  const here = async () => {
    const req = pendingRequestId(orderId);
    const p = req ? (await listPendingOrders({ includeCancelled: true })).find((x) => x.requestId === req) : undefined;
    if (req && !p) throw new Error('This order is not in the queue any more. Open the order again.');
    const note = pendingRequestId(orderId) === null ? await noteOf(orderId) : undefined;
    const why = refusal(orderId, p?.invoiceRef ?? note?.invoiceNumber, note?.status ?? 'open', p?.cancelled === true, true);
    if (why) throw new Error(why);
    const approved = await approveHere(approval);
    const action: CancelOrderAction = {
      op: 'cancelOrder',
      orderId,
      reason,
      approval: approved,
      at: new Date().toISOString(),
      ...withBases(await basesFor([orderId])),
    };
    queueEdit(action, title(orderId, p?.invoiceRef ?? note?.invoiceNumber));
  };
  return directOrHere([orderId], direct, here);
}

/** "Cancel all" of a bill: every order on it that is not cancelled, the real ones (read from the bill) and the queued ones. */
export async function cancelInvoiceOrQueue(invoiceNumber: string, reason: string, approval: EditorApproval, direct: () => Promise<void>): Promise<void> {
  const pending = (await listPendingOrders()).filter((p) => p.invoiceRef === invoiceNumber);
  const here = async () => {
    if (!invoiceNumber.startsWith('off-') && loadView && ![...orderNotes.values()].some((n) => n.invoiceNumber === invoiceNumber)) {
      try {
        await loadView(invoiceNumber);
      } catch {
        // see noteOf
      }
    }
    const real = [...orderNotes.values()].filter((n) => n.invoiceNumber === invoiceNumber && n.status !== 'cancelled');
    const ids = [...real.map((n) => n.orderId), ...pending.map((p) => `${PENDING_ORDER_PREFIX}${p.requestId}`)];
    if (ids.length === 0) throw new Error('No cancellable orders found for this bill (already cancelled, or not saved on this computer).');
    for (const n of real) {
      if (lockedByActions(n.orderId, invoiceNumber, queuedActions()) === 'paid') throw new Error('Payment is already recorded for this bill, so it cannot be cancelled.');
    }
    const approved = await approveHere(approval);
    const action: CancelInvoiceAction = {
      op: 'cancelInvoice',
      invoiceNumber,
      orderIds: ids,
      reason,
      approval: approved,
      at: new Date().toISOString(),
      ...withBases(await basesFor(ids)),
    };
    queueEdit(action, `invoice ${invoiceNumber}`);
  };
  // A bill of queued orders only ("off-...") has no database invoice to cancel directly.
  return directOrHere(pending.map((p) => `${PENDING_ORDER_PREFIX}${p.requestId}`), direct, here);
}

/** The value before tax of an order (a fixed discount is capped at a share of it), from the queue or the order as noted. */
async function orderValueOf(orderId: string): Promise<number | undefined> {
  if (pendingRequestId(orderId) !== null) {
    const p = (await listPendingOrders({ includeCancelled: true })).find((x) => `${PENDING_ORDER_PREFIX}${x.requestId}` === orderId);
    return p ? p.subtotal + p.containerCharge : undefined;
  }
  const b = (await basesFor([orderId]))[0] ?? collectBases(queuedActions()).get(orderId);
  return b ? b.subtotal + b.containerCharge : undefined;
}

/** A discount (or complimentary, or none) given here. The caller has validated the payload's shape. */
export async function discountOrQueue(
  p: { orderIds: string[]; mode: DiscountAction['mode']; value: number | null; reason: string | null },
  direct: () => Promise<void>,
  opts: { justPlaced?: boolean } = {},
): Promise<void> {
  const here = async () => {
    const options = await db.orderAdmin.getDiscountOptions();
    const orderValue = p.mode === 'amount' && p.orderIds.length === 1 ? await orderValueOf(p.orderIds[0]) : undefined;
    const bad = checkDiscount({ mode: p.mode, value: p.value, reason: p.reason, orderCount: p.orderIds.length, ...(orderValue !== undefined ? { orderValue } : {}) }, options);
    if (bad) throw new Error(bad);
    for (const id of p.orderIds) {
      const req = pendingRequestId(id);
      const pend = req ? (await listPendingOrders({ includeCancelled: true })).find((x) => x.requestId === req) : undefined;
      const note = pendingRequestId(id) === null ? await noteOf(id) : undefined;
      if (pend?.cancelled || note?.status === 'cancelled') throw new Error('This order is already cancelled, so its discount cannot be changed.');
      const locked = lockedByActions(id, pend?.invoiceRef ?? note?.invoiceNumber, queuedActions());
      if (locked || (note && note.status !== 'open')) throw new Error('This order is already billed or completed, so its discount cannot be changed.');
    }
    const action: DiscountAction = {
      op: 'discount',
      orderIds: p.orderIds,
      mode: p.mode,
      value: p.value,
      reason: p.reason,
      byName: 'You (not synced yet)',
      at: new Date().toISOString(),
      ...withBases(await basesFor(p.orderIds)),
    };
    const first = p.orderIds[0];
    queueEdit(action, title(first, (await noteOf(first))?.invoiceNumber));
  };
  return directOrHere(p.orderIds, direct, here, opts.justPlaced === true && p.orderIds.every((id) => pendingRequestId(id) === null));
}

export type { SetOrderDiscountPayload };
