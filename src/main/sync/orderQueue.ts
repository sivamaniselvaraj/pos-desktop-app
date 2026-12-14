/**
 * orderQueue.ts
 * ---------------------------------------------------------------------------
 * The order queue (docs/ORDER_QUEUE.md): every new order, from New order on
 * this computer and from the waiters' phones, is saved in the encrypted local
 * database (order-queue.json where it is not available) first and then sent to the database one at a time, oldest first,
 * by the rules in orderQueueCore.ts. Each request carries a request id that
 * the database keeps with the order, so a retry never makes a second order.
 *
 * The managers register how to send their kind of request
 * (registerOrderRunner): orderEntryManager for 'pos', remoteOrderManager for
 * 'phone'. This file only stores, orders, retries and tells the screen.
 * ---------------------------------------------------------------------------
 */
import { app, type BrowserWindow } from 'electron';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { db, offline, announceLocalChange } from '../data';
import { estimateEditedOrder, estimateTotals, ratesFromTotals, taxRatesForEstimates } from '../orderPricing';
import type { PendingOrder } from './pendingOrdersCore';
import { getCachedMenuItems } from '../menuCache';
import { allocateOfflineRefs } from './offlineNumbers';
import { printQueue } from '../printers/printQueueManager';
import { printKot } from '../printers/printerManager';
import { DINE_IN_ORDER_TYPE, PICK_UP_ORDER_TYPE, type FoodOrder, type OrderItem } from '../../shared/types';
import { IpcChannels } from '../../shared/ipc';
import type { OrderQueueEvent, OrderQueueStatus, OrderSyncEntry, OrderSyncLog, OrderSyncNowResult } from '../../shared/orderQueueTypes';
import { refreshLocalCopy } from '../offline/offlineManager';
import { addSyncEntry, parseSyncLog, syncLogView } from './orderSyncLogCore';
import { rememberPlacedOrder, startRecentOrders } from './recentOrders';
import { closedInvoices, isEditAction, keepsTrying, type OrderAction } from './orderActionsCore';
import { applyEditsToPending, liveOnly, withLineMarks } from './offlineEditsCore';
import {
  classifyOrderError,
  OrderQueue,
  queueRef,
  type QueueInput,
  type QueueJob,
  type QueueJobKind,
  type QueueStore,
} from './orderQueueCore';
import { getPrinterFor } from '../settings/settingsManager';
import { orderManager } from '../orderManager';

const FILE_NAME = 'order-queue.json';

/** A runner's answer; `event` is what the screen shows if it finished after the screen stopped waiting. */
export interface QueueRunResult {
  value: unknown;
  event: Omit<OrderQueueEvent, 'id' | 'kind' | 'label' | 'outcome'>;
}

type Runner = (job: QueueJob<unknown>) => Promise<QueueRunResult>;
/** Builds the KOT of a queued request from what is saved with it (menu names from the menu cache). */
type KotBuilder = (job: QueueJob<unknown>) => FoodOrder;
/**
 * Runs right after a queued request's KOT printed here (printQueuedKot): a
 * takeaway order's bill (sync/takeawayBill.ts). Answers a note for the screen
 * or null; a throw is reported without undoing the KOT.
 */
type AfterKot = (job: QueueJob<unknown>) => Promise<string | null>;
/**
 * What a queued request is: its order type and table (for its temporary
 * numbers), and what the screens show of it while it waits (listPendingOrders).
 * Without totals they are estimated from the menu cache.
 */
export interface JobDetails {
  orderType: 'dine_in' | 'pickup' | 'takeaway';
  tableId: string | null;
  tableNumber: string | null;
  tableFloor: string | null;
  customerName: string | null;
  customerPhone: string | null;
  notes: string | null;
  /** unitPrice: the price New order showed (absent for a phone's order); for estimates after an offline edit. */
  items: { menuItemId: string; quantity: number; note: string | null; unitPrice?: number }[];
  totals?: { subtotal: number; tax: number; containerCharge: number; total: number; discountAmount: number };
}
/** The order type and table of a queued request (for its temporary numbers). */
type JobInfo = (job: QueueJob<unknown>) => JobDetails;
const runners = new Map<QueueJobKind, Runner>();
const kotBuilders = new Map<QueueJobKind, KotBuilder>();
const afterKots = new Map<QueueJobKind, AfterKot>();
const jobInfos = new Map<QueueJobKind, JobInfo>();

/** A refusal that must not be retried, whatever its words say. */
export class FinalOrderError extends Error {
  readonly final = true;
}

export function registerOrderRunner(kind: QueueJobKind, run: Runner, kot?: KotBuilder, info?: JobInfo, afterKot?: AfterKot): void {
  runners.set(kind, run);
  if (kot) kotBuilders.set(kind, kot);
  if (info) jobInfos.set(kind, info);
  if (afterKot) afterKots.set(kind, afterKot);
}

/** Temporary numbers for a queued request (offlineNumbers.ts): the next "off-" numbers, or its table's bill. */
function refsFor(job: QueueJob<unknown>) {
  const info = jobInfos.get(job.kind)?.(job) ?? { orderType: PICK_UP_ORDER_TYPE, tableId: null };
  const waiting = getQueue()
    .list()
    .filter((j) => j.id !== job.id && j.offlineInvoiceRef)
    .map((j) => {
      const ji = jobInfos.get(j.kind)?.(j);
      return { tableId: ji?.tableId ?? null, orderType: ji?.orderType ?? PICK_UP_ORDER_TYPE, offlineInvoiceRef: j.offlineInvoiceRef ?? null };
    });
  // Bills printed offline take no new rounds: a round after one starts a new bill (docs/OFFLINE_BILLS.md).
  return allocateOfflineRefs({ ...info, waiting, closedInvoices: closedInvoices(queuedPayloads<OrderAction>('action')) });
}

let filePath: string | null = null;
function getFilePath(): string {
  if (!filePath) {
    const dir = app.isPackaged ? app.getPath('userData') : app.getAppPath();
    filePath = join(dir, FILE_NAME);
  }
  return filePath;
}

/** The JSON file: used only where the local database is not available (the 32-bit build, or it failed to open). */
function loadJson(): QueueJob<unknown>[] {
  const p = getFilePath();
  if (!existsSync(p)) return [];
  const parsed = JSON.parse(readFileSync(p, 'utf8')) as { version?: number; jobs?: QueueJob<unknown>[] };
  return Array.isArray(parsed.jobs) ? parsed.jobs.filter((j) => j && typeof j.id === 'string') : [];
}

function saveJson(jobs: QueueJob<unknown>[]): void {
  const p = getFilePath();
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, jobs }, null, 1), 'utf8');
  renameSync(tmp, p); // atomic: a power cut leaves the old file or the new one
}

/**
 * Where the queue is kept: the encrypted local database (local-store.db,
 * table order_queue, one transaction per change, synchronous=FULL), or
 * order-queue.json when that database is not available. Requests found in
 * the JSON file (an older version, or a time the database could not be
 * written) are moved into the database on start and the file is renamed
 * order-queue.json.imported-<time>, never deleted.
 */
const queueStore: QueueStore<unknown> = {
  load() {
    const local = offline.getStore();
    if (!local) {
      queueWhere = 'file';
      return loadJson();
    }
    const rows = local.loadOrderQueue() as QueueJob<unknown>[];
    let fromFile: QueueJob<unknown>[] = [];
    try {
      fromFile = loadJson();
    } catch (err) {
      console.error('[orderQueue] could not read order-queue.json:', err instanceof Error ? err.message : err);
    }
    const missing = fromFile.filter((j) => !rows.some((r) => r.id === j.id));
    const all = [...rows, ...missing].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    if (fromFile.length > 0) {
      local.saveOrderQueue(all);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      renameSync(getFilePath(), `${getFilePath()}.imported-${stamp}`);
      console.log(`[orderQueue] moved ${missing.length} order request(s) from order-queue.json into the local database`);
    }
    queueWhere = 'local-db';
    return all;
  },
  save(jobs) {
    const local = offline.getStore();
    if (local) {
      try {
        local.saveOrderQueue(jobs);
        queueWhere = 'local-db';
        return;
      } catch (err) {
        // Never lose a request: write the file instead; the next start moves it back in.
        console.error('[orderQueue] could not write the local database, using order-queue.json:', err instanceof Error ? err.message : err);
      }
    }
    queueWhere = 'file';
    saveJson(jobs);
  },
};

/** Where the queue was last read or written, for the log. */
let queueWhere: 'local-db' | 'file' = 'file';

let getWindow: () => BrowserWindow | null = () => null;
let queue: OrderQueue<unknown, QueueRunResult> | null = null;
let offMonitor: (() => void) | null = null;

function send(channel: string, payload: unknown): void {
  const win = getWindow();
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function getQueue(): OrderQueue<unknown, QueueRunResult> {
  if (!queue) {
    queue = new OrderQueue<unknown, QueueRunResult>({
      store: queueStore,
      run: async (job) => {
        const runner = runners.get(job.kind);
        if (!runner) throw new FinalOrderError(`No sender for ${job.kind} orders.`);
        return runner(job);
      },
      classify: (err) =>
        err && typeof err === 'object' && (err as { final?: boolean }).final === true ? 'fail' : classifyOrderError(err),
      // Offline: nothing is sent and no try counted; the reconnect (startOrderQueue) sends at once.
      isOnline: () => !offline.workingOffline(),
      // A bill printed or a payment taken here never stops trying by itself (docs/OFFLINE_BILLS.md).
      keepTrying: (job) => job.kind === 'action' && keepsTrying(job.payload),
      onChange: (status) => {
        send(IpcChannels.ORDER_QUEUE_STATUS, status);
        announceIfQueuedOrdersChanged(status);
      },
      onDone: (job, result, waited) => {
        if (job.kind !== 'action') {
          if (result.event.orderId) placedIds.set(job.id, result.event.orderId);
          if (result.event.invoiceNumber) placedInvoices.set(job.id, result.event.invoiceNumber);
          recordSync(job, 'placed', result.event, null);
          void rememberPlaced(job, result.event, new Date().toISOString());
        }
        if (!waited && job.kind !== 'action') {
          send(IpcChannels.ORDER_QUEUE_EVENT, {
            id: job.id, kind: job.kind, label: job.label, outcome: 'placed', ...result.event,
          } satisfies OrderQueueEvent);
        }
      },
      onFailed: (job, message, waited) => {
        recordSync(job, 'failed', {}, message);
        if (!waited) {
          send(IpcChannels.ORDER_QUEUE_EVENT, {
            id: job.id, kind: job.kind, label: job.label, outcome: 'failed', error: message,
          } satisfies OrderQueueEvent);
        }
      },
      log: (m) => console.log(m),
    });
  }
  return queue;
}

/**
 * The Orders list, the Dashboard and the KDS board show the queued orders
 * (listPendingOrders), so they reload when an order joins or leaves the queue
 * or changes state (docs/ORDER_QUEUE.md "Queued orders on the screens").
 */
let lastQueuedKey = '';
function announceIfQueuedOrdersChanged(status: OrderQueueStatus): void {
  const key = status.jobs
    .map((j) => `${j.id}:${j.state === 'sending' ? 'retrying' : j.state}:${j.waitingForConnection}:${j.ref}:${j.offlineInvoiceRef ?? ''}`)
    .join('|');
  if (key === lastQueuedKey) return;
  lastQueuedKey = key;
  announceLocalChange(['orders', 'tables']);
}

/** Menu item names from the menu cache, by id. */
function menuNames(): Map<string, string> {
  const names = new Map<string, string>();
  for (const it of getCachedMenuItems().items) if (typeof it.name === 'string') names.set(String(it.id), it.name);
  return names;
}

/** A queued order's totals: the request's own (New order), else estimated from the tax rates (phones), else zero. */
function totalsOf(d: JobDetails, rates: Awaited<ReturnType<typeof taxRatesForEstimates>>): NonNullable<JobDetails['totals']> {
  if (d.totals) return d.totals;
  return rates
    ? { ...estimateTotals(d.items, d.orderType === PICK_UP_ORDER_TYPE, rates), discountAmount: 0 }
    : { subtotal: 0, tax: 0, containerCharge: 0, total: 0, discountAmount: 0 };
}

/** The fields a queued order shows on the screens, the same while it waits and once placed. */
function orderFields(job: QueueJob<unknown>, d: JobDetails, names: Map<string, string>) {
  return {
    kind: job.kind === 'phone' ? ('phone' as const) : ('pos' as const),
    createdAt: job.createdAt,
    orderType: d.orderType,
    tableId: d.tableId,
    tableNumber: d.tableNumber,
    tableFloor: d.tableFloor,
    customerName: d.customerName,
    customerPhone: d.customerPhone,
    notes: d.notes,
    items: d.items.map((i) => ({ ...i, name: names.get(i.menuItemId) ?? 'Item' })),
  };
}

/**
 * The orders still in this computer's queue, as the screens show them before
 * they reach the database: names from the menu cache, totals from the
 * request (New order) or estimated (phones). Oldest first.
 */
export async function listPendingOrders(opts: { includeCancelled?: boolean } = {}): Promise<PendingOrder[]> {
  if (!queue || queue.size === 0) return [];
  const q = queue;
  const views = new Map(q.status().jobs.map((v) => [v.id, v]));
  const names = menuNames();
  let rates: Awaited<ReturnType<typeof db.orderEntry.getTaxRates>> | null = null;
  const out: PendingOrder[] = [];
  for (const job of q.list()) {
    const v = views.get(job.id);
    const d = jobInfos.get(job.kind)?.(job);
    if (!v || !d) continue;
    if (!d.totals) rates ??= await taxRatesForEstimates();
    const totals = totalsOf(d, rates);
    out.push({
      requestId: job.id,
      ...orderFields(job, d, names),
      state: v.state,
      waitingForConnection: v.waitingForConnection,
      ref: v.ref,
      invoiceRef: v.offlineInvoiceRef,
      subtotal: totals.subtotal,
      tax: totals.tax,
      containerCharge: totals.containerCharge,
      discountAmount: totals.discountAmount,
      total: totals.total,
      kotPrinted: v.kotPrinted,
    });
  }
  // Edits, removes, discounts and cancels made on these orders while they wait (docs/OFFLINE_EDITS.md).
  const edits = queuedPayloads<OrderAction>('action');
  if (!edits.some(isEditAction)) return out;
  const marked = out.map(withLineMarks);
  // Never left as they were (2026-12-12, docs/OFFLINE_EDITS.md "Re-pricing offline"): the dishes at the
  // price they were ordered at; tax rates from this computer's copy, else the last ones read, else the
  // order's own average rate.
  const known = rates ?? (await taxRatesForEstimates());
  const edited = applyEditsToPending(marked, edits, (items, orderType, discount, was) =>
    estimateEditedOrder(items, orderType === PICK_UP_ORDER_TYPE, known ?? ratesFromTotals(was), discount),
  );
  return opts.includeCancelled ? edited : liveOnly(edited);
}

/**
 * Remembers a placed order for the screens' older copies (docs/ORDER_QUEUE.md "Orders placed just before
 * going offline"): if the connection drops before they read it again, they still show it.
 */
async function rememberPlaced(job: QueueJob<unknown>, ev: QueueRunResult['event'], placedAt: string): Promise<void> {
  try {
    const d = jobInfos.get(job.kind)?.(job);
    if (!d || !ev.orderId) return;
    const totals = totalsOf(d, d.totals ? null : await taxRatesForEstimates());
    // The database's own total and discount, when the sender reported them.
    const total = typeof ev.total === 'number' ? ev.total : totals.total;
    const discountAmount = typeof ev.discountAmount === 'number' ? ev.discountAmount : totals.discountAmount;
    rememberPlacedOrder({
      placedAt,
      requestId: job.id,
      orderId: ev.orderId,
      orderNumber: ev.orderNumber ?? 0,
      invoiceNumber: ev.invoiceNumber ?? null,
      ...orderFields(job, d, menuNames()),
      subtotal: totals.subtotal,
      tax: totals.tax,
      containerCharge: totals.containerCharge,
      discountAmount,
      total,
    });
  } catch (err) {
    console.error('[orderQueue] could not remember the placed order:', err instanceof Error ? err.message : err);
  }
}

/** Order ids of requests placed in this run (the sync history keeps them for 2 days too). */
const placedIds = new Map<string, string>();

/** The order a request made, once it is placed; null while it is not (still queued, failed, or unknown). */
export function placedOrderId(requestId: string): string | null {
  return placedIds.get(requestId) ?? readSyncLog().find((e) => e.id === requestId && e.outcome === 'placed')?.id ?? null;
}

const placedInvoices = new Map<string, string>();

/** The final invoice of the order a request made, once it is placed (offline bills: a bill or payment on "off-" numbers). */
export function placedInvoiceNumber(requestId: string): string | null {
  return (
    placedInvoices.get(requestId) ??
    readSyncLog().find((e) => e.id === requestId && e.outcome === 'placed')?.invoiceNumber ??
    null
  );
}

/** Whether a request (order or action) with this id is still in the queue, and its state. */
export function queuedState(id: string): QueueJob<unknown>['state'] | null {
  return queue?.get(id)?.state ?? null;
}

/** True while something in the queue is still to be sent (failed ones aside): a new action must go behind it. */
export function queueHasWork(): boolean {
  return (queue?.list() ?? []).some((j) => j.state !== 'failed');
}

/** The payloads of the waiting jobs of one kind, oldest first (failed ones left out). */
export function queuedPayloads<P>(kind: QueueJobKind): P[] {
  return (queue?.list() ?? []).filter((j) => j.kind === kind && j.state !== 'failed').map((j) => j.payload as P);
}

/** Adds a request to the queue without waiting for it (an action made offline). */
export function enqueue<P>(input: QueueInput<P>): void {
  getQueue()
    .submit(input as QueueInput<unknown>)
    .catch(() => undefined); // the outcome is shown by onFailed / the queue list
}

/** Call once at start-up, after the window exists. Sends what an earlier run left in the queue. */
export function startOrderQueue(windowGetter: () => BrowserWindow | null): void {
  getWindow = windowGetter;
  startRecentOrders();
  const q = getQueue();
  console.log(`[orderQueue] kept in ${queueWhere === 'local-db' ? 'the local database' : 'order-queue.json'}`);
  if (q.size > 0) console.log(`[orderQueue] ${q.size} order request(s) left from the last run; sending them.`);
  q.start();
  // The connection came back: try at once instead of waiting out the back-off.
  offMonitor?.();
  offMonitor = offline.monitor.onChange((snap) => {
    if (snap.state === 'online') q.kick();
  });
}

/** Sends what waits now, e.g. once a user who signed in offline is confirmed online (docs/OFFLINE_SIGN_IN.md). */
export function kickOrderQueue(): void {
  queue?.kick();
}

export function stopOrderQueue(): void {
  offMonitor?.();
  offMonitor = null;
  queue?.stop();
}

/** What a sender knows of a queued order, to print its KOT. */
export interface QueuedKotInput {
  orderType: 'dine_in' | 'pickup' | 'takeaway';
  tableNumber?: string;
  tableFloor?: string;
  items: { menuItemId: string; quantity: number; note?: string | null }[];
  notes: string | null;
  customerName: string | null;
  placedBy?: string;
}

/** A FoodOrder for printKot from a queued request: no order number yet, so it carries its queue reference. */
export function queuedKotOrder(job: QueueJob<unknown>, k: QueuedKotInput): FoodOrder {
  const names = new Map<string, string>();
  for (const it of getCachedMenuItems().items) names.set(String(it.id), String(it.name ?? ''));
  return {
    id: job.id,
    orderNumber: 0,
    offlineRef: job.offlineOrderRef ?? queueRef(job.id),
    customerName: k.customerName ?? '',
    items: k.items.map((i, n) => ({
      id: `${job.id}-${n}`,
      menuItemId: i.menuItemId,
      name: names.get(i.menuItemId) || 'Item (menu not loaded)',
      quantity: i.quantity,
      unitPrice: 0,
      ...(i.note ? { notes: i.note } : {}),
    })),
    subtotal: 0,
    tax: 0,
    total: 0,
    orderType: k.orderType,
    ...(k.notes ? { specialNotes: k.notes } : {}),
    createdAt: job.createdAt,
    ...(k.tableNumber ? { tableNumber: k.tableNumber } : {}),
    // The floor picks the floor's printers; null = the printers without a floor (no database lookup offline).
    tableFloor: k.tableFloor ?? null,
    ...(k.placedBy ? { placedBy: k.placedBy } : {}),
  };
}

/** How long to wait when the health check already says the database cannot be reached. */
const OFFLINE_WAIT_MS = 1500;

/**
 * Saves the request and waits up to `ms` (1.5 s when offline) for the
 * database's answer (see OrderQueue.submitAndWait). When it is not placed in
 * that time, its KOT is printed here at once (printQueuedKot), so the kitchen
 * starts while the order waits.
 */
export async function submitOrder<P>(input: QueueInput<P>, ms: number) {
  const wait = offline.workingOffline() ? Math.min(ms, OFFLINE_WAIT_MS) : ms;
  const q = getQueue();
  let r = await q.submitAndWait(input as QueueInput<unknown>, wait);
  if (!r.done) {
    // Its temporary order and invoice numbers, given now so the screen shows them with "Saved, sending".
    const job = q.assignOfflineRefs(r.job.id, refsFor);
    if (job) r = { done: false, job };
  }
  if (!r.done && !r.job.kotPrinted) {
    void printQueuedKot(r.job.id).then((res) => {
      if (!res.ok) console.warn(`[orderQueue] KOT for queued order ${r.job.ref} not printed: ${res.message}`);
    });
  }
  return r;
}

/**
 * Prints the KOT of an order still waiting in the queue (docs/ORDER_QUEUE.md):
 * marked first (claimLocalKot, saved with the request), then printed through
 * the print queue like every print. The order is later saved with its lines
 * already printed, so the normal KOT never repeats it. A failed print takes
 * the mark back, so the KOT prints the normal way once the order is placed.
 */
export async function printQueuedKot(id: string): Promise<{ ok: boolean; message: string }> {
  const q = getQueue();
  // A send in flight did not carry the mark: wait for it (it may place the order, then nothing to do here).
  let claim = q.claimLocalKot(id, refsFor);
  for (let i = 0; claim === 'busy' && i < 70; i++) {
    await new Promise((r) => setTimeout(r, 500));
    claim = q.claimLocalKot(id, refsFor);
  }
  if (claim === 'gone') return { ok: true, message: 'The order is placed; its KOT prints the normal way.' };
  if (claim === 'done') return { ok: true, message: 'The KOT was already printed.' };
  if (claim === 'busy') return { ok: false, message: 'The order is still being sent. Try again in a moment.' };
  const job = q.get(id);
  const build = job ? kotBuilders.get(job.kind) : undefined;
  if (!job || !build) {
    q.releaseLocalKot(id);
    return { ok: false, message: 'This order cannot print a KOT here.' };
  }
  try {
    const order = build(job);
    const targetRole = order.orderType === DINE_IN_ORDER_TYPE ? 'waiter' : 'kitchen';
    const targetPrinter = getPrinterFor(targetRole);
    if (!targetPrinter) {
          const roleLabel = targetRole === 'waiter' ? 'Waiter' : 'Kitchen';
          const msg = `No ${roleLabel.toLowerCase()} printer configured. Add a "${roleLabel}" printer in Settings to print KOTs.`;

          return { ok: false, message: msg };
        }
    const outcome = await printQueue.enqueue(() => printKot(order, targetPrinter));
    const partial = '';//describePartial(outcome);
    console.log(`[orderQueue] offline KOT ${order.offlineRef} printed${partial ? ` (${partial})` : ''}`);
    send(IpcChannels.ORDER_QUEUE_STATUS, q.status());
    let message = partial ?? 'KOT printed.';
    // A takeaway order's bill, right after its KOT (docs/ORDER_QUEUE.md "Takeaway bill with the KOT").
    const after = afterKots.get(job.kind);
    if (after) {
      try {
        const note = await after(job);
        if (note) message = `${message} ${note}`;
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        console.warn(`[orderQueue] bill for queued order ${order.offlineRef} not printed: ${why}`);
        message = `${message} The bill did not print (${why}); use Print Bill on the Takeaway tab.`;
      }
    }
    return { ok: true, message };
  } catch (err) {
    q.releaseLocalKot(id);
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, message };
  }
}

export function getOrderQueueStatus(): OrderQueueStatus {
  return getQueue().status();
}

/**
 * Sync now (Order sync page): checks the connection at once, puts every
 * waiting, retrying and failed order back in line (oldest first, one at a
 * time as always), then reads this computer's copy again (menu, settings,
 * tables, order cache, last order numbers). Offline, the orders still wait
 * and are sent as soon as the connection is back.
 */
export async function syncOrdersNow(): Promise<OrderSyncNowResult> {
  let online = false;
  try {
    online = await offline.monitor.checkNow();
  } catch {
    online = false;
  }
  const sent = getQueue().retryAll();
  send(IpcChannels.ORDER_QUEUE_STATUS, getQueue().status());
  if (!online) {
    return {
      online, sent, refreshed: false,
      message: sent > 0
        ? `The database cannot be reached. ${sent} order${sent === 1 ? '' : 's'} will be sent as soon as the connection is back.`
        : 'The database cannot be reached. Nothing is waiting to be sent.',
    };
  }
  await refreshLocalCopy();
  const what = sent > 0 ? `Sending ${sent} order${sent === 1 ? '' : 's'}` : 'No orders waiting';
  return { online, sent, refreshed: true, message: `${what}; menu, tables, orders and numbers updated.` };
}

export function retryQueuedOrder(id: string): boolean {
  return getQueue().retry(id);
}

const SYNC_LOG_KEY = 'order_sync_log';
/** In memory when the local database is not available (lost on restart). */
let syncLogMemory: OrderSyncEntry[] = [];

function readSyncLog(): OrderSyncEntry[] {
  const local = offline.getStore();
  if (!local) return syncLogMemory;
  try {
    return parseSyncLog(local.getMeta(SYNC_LOG_KEY));
  } catch {
    return syncLogMemory;
  }
}

/**
 * Order sync history (docs/ORDER_QUEUE.md): every request that left the
 * queue, placed or not, for the Order sync page. Kept in the local database
 * meta table for 2 days; never sent anywhere.
 */
function recordSync(job: QueueJob<unknown>, outcome: 'placed' | 'failed', ev: QueueRunResult['event'], error: string | null): void {
  const entry: OrderSyncEntry = {
    id: job.id,
    kind: job.kind,
    label: job.label,
    outcome,
    entryMode: job.offlineOrderRef ? 'offline' : 'online',
    createdAt: job.createdAt,
    finishedAt: new Date().toISOString(),
    attempts: job.attempts,
    orderNumber: ev.orderNumber ?? null,
    invoiceNumber: ev.invoiceNumber ?? null,
    offlineOrderRef: job.offlineOrderRef ?? null,
    offlineInvoiceRef: job.offlineInvoiceRef ?? null,
    kotPrinted: job.kotPrinted === true,
    error,
  };
  const list = addSyncEntry(readSyncLog(), entry);
  syncLogMemory = list;
  try {
    offline.getStore()?.setMeta(SYNC_LOG_KEY, JSON.stringify(list));
  } catch (err) {
    console.error('[orderQueue] could not save the order sync history:', err instanceof Error ? err.message : err);
  }
  send(IpcChannels.ORDER_SYNC_LOG, syncLogView(list));
}

export function getOrderSyncLog(): OrderSyncLog {
  return syncLogView(readSyncLog());
}
