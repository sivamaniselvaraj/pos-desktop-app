import { db, offline } from '../data';
import { createSwrCache } from './swrCache';
import { config } from '../config';
import { getMyAccess } from '../settings/accessManager';
import { orderManager } from '../orderManager';
import { printQueue } from '../printQueueManager';
import { listManagedTables, saveManagedTable } from '../tables/tablesManager';
import { tablesFromCards, toApiTables } from '../tables/phoneTables';
import { ApiMyOrder, DINE_IN_ORDER_TYPE, PICK_UP_ORDER_TYPE, PRINT_KOT_ONLY, type ApiTable, type PhoneKotSettings, type RemoteOrderRequest, type RemoteOrderResult } from '../../shared/types';
import { BadRemoteOrder, NewTableRequest } from './remoteOrderValidation';
import { alertNewPhoneOrder } from '../alerts/desktopAlerts';
import { FinalOrderError, queuedKotOrder, registerOrderRunner, submitOrder, type QueueRunResult } from '../sync/orderQueue';
import type { FoodOrder } from '../../shared/types';
import { noteLastNumbers, noteTableCards } from '../sync/offlineNumbers';
import type { QueueJob } from '../sync/orderQueueCore';

export { BadRemoteOrder, validateNewTable, validateRemoteOrder } from './remoteOrderValidation';

/**
 * remoteOrderManager.ts: what phones may do through the desktop app.
 * Phones never talk to the database. They read the tables here, and send orders
 * here; the desktop places them (as the phone's user) and prints the kitchen
 * ticket itself.
 */

/**
 * One database call when the bill list carries each table's Tables-page status
 * and active flag (db/migrations/table_bills_floor.sql, 2026-11-27); else the
 * older two reads (tables list, which is two round trips, and the bill list).
 * Both give the same answer.
 */
let billsCarryTableFields: boolean | null = null; // learnt from the first read

/** Table id -> number from the last tables read, so a new-order alert can name the table without a database call. */
const tableNumbers = new Map<string, string>();
/** Table id -> floor from the same read, for a KOT printed while a phone order waits in the order queue. */
const tableFloors = new Map<string, string>();

async function loadTables(): Promise<ApiTable[]> {
  const tables = await readTables();
  tableNumbers.clear();
  tableFloors.clear();
  for (const t of tables) {
    tableNumbers.set(t.tableId, t.tableNumber);
    if (t.floor) tableFloors.set(t.tableId, t.floor);
  }
  return tables;
}

async function readTables(): Promise<ApiTable[]> {
  // Older database already seen: both reads side by side, as before.
  const managedEarly = billsCarryTableFields === false ? listManagedTables() : null;
  const cards = await db.tables.listCards();
  noteTableCards(cards); // running bills and the newest invoice, for temporary numbers offline
  if (cards.length > 0) billsCarryTableFields = cards[0].managedStatus !== undefined;
  if (billsCarryTableFields) return tablesFromCards(cards);
  const managed = await (managedEarly ?? listManagedTables());
  return toApiTables(
    managed.map((m) => ({ tableId: m.tableId, tableNumber: m.tableNumber, floor: m.floor, capacity: m.capacity, status: m.status, isActive: m.isActive })),
    cards,
  );
}

/**
 * The phones' tables list (docs/API_CACHE.md). Fresh for 2 seconds, so many
 * phones polling cost one database call. Up to 10 seconds old it is answered at
 * once while one refresh runs in the background (not while offline: then every
 * call waits and sees the real error). Any order or table change, on this PC at
 * once and from other PCs through live updates, drops it.
 */
export const TABLES_FRESH_MS = 2000;
export const TABLES_STALE_MS = 10_000;
const tablesCache = createSwrCache<ApiTable[]>({
  load: loadTables,
  freshMs: TABLES_FRESH_MS,
  staleMs: TABLES_STALE_MS,
  allowStale: () => !offline.monitor.isOffline(),
  key: () => config.outletId,
  onBackgroundError: (err:any) => console.warn('[api] tables refresh failed:', err instanceof Error ? err.message : err),
});

/** Drops the tables cache so the next GET /api/tables reads fresh data (live updates, local writes). */
export function invalidateTablesForPhones(): void {
  tablesCache.invalidate(); // a read started before the change is not kept either
}

/** Tables of this outlet with status and details, through the cache above. */
export function getTablesForPhones(): Promise<ApiTable[]> {
  return tablesCache.get();
}

/**
 * Adds a table for the phone's user (POST /api/tables) through the Tables page's
 * own save (saveManagedTable), passing the phone's user id: the database checks
 * that user's tables.manage and outlet, and records them as the creator. Returns
 * the table as GET /api/tables/{tableId} would.
 */
export async function addTableForPhone(req: NewTableRequest, userId: string): Promise<ApiTable> {
  if (!userId) throw new BadRemoteOrder('This device is not tied to a user. Pair it again.');
  const tableId = await saveManagedTable(
    { tableNumber: req.tableNumber, floor: req.floor ?? '', capacity: req.capacity, status: 'available' },
    userId,
  );
  invalidateTablesForPhones(); // a new table
  const table = (await getTablesForPhones()).find((t) => t.tableId === tableId);
  if (!table) throw new Error('The table was saved but could not be read back.');
  return table;
}

/** The unsettled orders this waiter placed. Not cached: the phone wants them live. */
export async function getMyOrders(waiterId: string): Promise<ApiMyOrder[]> {
  return db.remoteOrders.listMyOrders(waiterId);
}

/** Marks one item of the waiter's own open order as served. */
export async function markItemServed(waiterId: string, orderId: string, itemId: string) {
  return db.remoteOrders.markItemServed({ waiterId, orderId, itemId });
}

const KOT_TTL_MS = 30_000;
let kotCache: { at: number; value: PhoneKotSettings } | null = null;

/** Overdue thresholds and kitchen steps for phones. Cached for 30 seconds: they change rarely. */
export async function getKotSettingsForPhones(waiterId: string): Promise<PhoneKotSettings> {
  if (kotCache && Date.now() - kotCache.at < KOT_TTL_MS) return { ...kotCache.value, serverTime: new Date().toISOString() };
  const value = await db.remoteOrders.getKotSettings(waiterId);
  kotCache = { at: Date.now(), value };
  return value;
}

export async function getPhoneConfig(): Promise<{ currencyCode: string; locale: string; taxLabel: string; timezone: string }> {
  const org = (await getMyAccess())?.org;
  return {
    currencyCode: org?.currencyCode ?? 'INR',
    locale: org?.locale ?? 'en-IN',
    taxLabel: org?.taxLabel ?? 'Tax',
    timezone: org?.timezone ?? 'Asia/Kolkata',
  };
}

/** What is saved in the queue for one phone order (docs/ORDER_QUEUE.md). */
interface PhoneOrderJob {
  req: RemoteOrderRequest;
  userId: string;
  deviceName: string;
  deviceId: string;
}

/**
 * How long a phone's POST /api/orders waits for the database before the reply says it is queued
 * (503, code ORDER_QUEUED). Under the 10 s read time-out phone HTTP clients often use.
 */
export const PHONE_WAIT_MS = 8_000;

/**
 * Saves the phone's order in the order queue, which sends it with the phone's
 * own clientRequestId (so a resend from the phone never makes a second order),
 * then waits up to PHONE_WAIT_MS. `queued` means it is saved on the desktop
 * and still being sent; the phone may resend the same request to ask again.
 */
export async function placeRemoteOrder(
  req: RemoteOrderRequest,
  userId: string,
  deviceName: string,
  deviceId: string,
): Promise<RemoteOrderResult | { queued: true; clientRequestId: string; attempts: number; lastError: string | null }> {
  if (!userId) throw new BadRemoteOrder('This device is not tied to a user. Pair it again.');
  if (!config.outletId) throw new Error('OUTLET_ID is not configured for this machine.');
  const count = req.items.reduce((n, i) => n + (Number(i.quantity) || 0), 0);
  const where =
    req.orderType === DINE_IN_ORDER_TYPE && req.tableId ? `Table ${tableNumbers.get(req.tableId) ?? '?'}` : 'Takeaway';
  const r = await submitOrder<PhoneOrderJob>(
    {
      id: req.clientRequestId,
      kind: 'phone',
      label: `${where} · ${count} item${count === 1 ? '' : 's'} · ${deviceName || 'phone'}`,
      payload: { req, userId, deviceName, deviceId },
    outletId: config.outletId,
    },
    PHONE_WAIT_MS,
  );
  if (r.done) return r.result.value as RemoteOrderResult;
  return { queued: true, clientRequestId: req.clientRequestId, attempts: r.job.attempts, lastError: r.job.lastError };
}

/**
 * Sends one queued phone order as the phone's user, then prints the kitchen
 * ticket in the background. If the printer is busy or off, the ticket is
 * retried by the KOT reconciliation job and shows on the desktop, so the
 * phone does not wait for the printer.
 */
async function sendRemoteOrder(job: QueueJob<unknown>): Promise<QueueRunResult> {
  const { req, userId, deviceName, deviceId } = job.payload as PhoneOrderJob;
  if (!config.outletId || job.outletId !== config.outletId) {
    throw new FinalOrderError('This order was saved for another outlet setup on this computer. Dismiss it.');
  }
  const orderType = req.orderType === DINE_IN_ORDER_TYPE ? DINE_IN_ORDER_TYPE : PICK_UP_ORDER_TYPE;
  const tableId = req.orderType === DINE_IN_ORDER_TYPE ? (req.tableId ?? null) : null;
  // The same idempotent function as New order, for this phone's waiter (docs/ORDER_QUEUE.md).
  const placed = await db.orderEntry.placeOrderOnce({
    outletId: config.outletId,
    orderType,
    tableId,
    items: req.items,
    clientRequestId: req.clientRequestId,
    customerName: req.customerName ?? null,
    customerPhone: req.customerPhone ?? null,
    notes: req.notes ?? null,
    waiterId: userId,
    deviceName,
    deviceId,
    kotPrinted: job.kotPrinted === true,
    offlineOrderRef: job.offlineOrderRef,
    offlineInvoiceRef: job.offlineInvoiceRef,
  });
  noteLastNumbers(placed);
  const result = { orderId: placed.orderId, orderNumber: placed.orderNumber ?? 0, duplicate: placed.duplicate };
  invalidateTablesForPhones(); // the table just changed

  if (!result.duplicate) {
    // Desktop alert (docs/DESKTOP_ALERTS.md): no database call, the table number comes from the last tables read.
    alertNewPhoneOrder({
      orderId: result.orderId,
      orderNumber: result.orderNumber,
      tableNumber: req.orderType === DINE_IN_ORDER_TYPE && req.tableId ? (tableNumbers.get(req.tableId) ?? null) : null,
      orderType: req.orderType === DINE_IN_ORDER_TYPE ? DINE_IN_ORDER_TYPE : PICK_UP_ORDER_TYPE,
      itemCount: req.items.reduce((n, i) => n + (Number(i.quantity) || 0), 0),
      deviceId,
      deviceName,
    });
  }

  if (config.outletId) {
    printQueue
      .enqueue(() => orderManager.handleIncoming(String(result.orderId), PRINT_KOT_ONLY))
      .then((r) => {
        if (!r.success) console.warn(`[remote] KOT for order ${result.orderNumber} not printed: ${r.message}`);
      })
      .catch((err) => console.error('[remote] KOT print failed:', err instanceof Error ? err.message : err));
  }
  return {
    value: result,
    event: {
      orderId: result.orderId,
      orderNumber: result.orderNumber,
      kotPrinted: job.kotPrinted === true,
      offlineOrderRef: job.offlineOrderRef,
      offlineInvoiceRef: job.offlineInvoiceRef,
    },
  };
}

/** The KOT of a phone order still in the queue (docs/ORDER_QUEUE.md): table from the last tables read, names from the menu cache. */
function phoneKot(job: QueueJob<unknown>): FoodOrder {
  const { req, deviceName } = job.payload as PhoneOrderJob;
  const dineIn = req.orderType === DINE_IN_ORDER_TYPE;
  return queuedKotOrder(job, {
    orderType: dineIn ? DINE_IN_ORDER_TYPE : PICK_UP_ORDER_TYPE,
    tableNumber: dineIn && req.tableId ? tableNumbers.get(req.tableId) : undefined,
    tableFloor: dineIn && req.tableId ? tableFloors.get(req.tableId) : undefined,
    items: req.items,
    notes: req.notes ?? null,
    customerName: req.customerName ?? null,
    placedBy: deviceName || undefined,
  });
}

registerOrderRunner('phone', sendRemoteOrder, phoneKot, (job) => {
  const { req } = job.payload as PhoneOrderJob;
  const dineIn = req.orderType === DINE_IN_ORDER_TYPE;
  const tableId = dineIn ? (req.tableId ?? null) : null;
  return { 
    orderType: dineIn ? DINE_IN_ORDER_TYPE : PICK_UP_ORDER_TYPE, 
    tableId,
    tableNumber: tableId ? (tableNumbers.get(tableId) ?? null) : null,
    tableFloor: tableId ? (tableFloors.get(tableId) ?? null) : null,
    customerName: req.customerName ?? null,
    customerPhone: req.customerPhone ?? null,
    notes: req.notes ?? null,
    items: req.items.map((i) => ({ menuItemId: i.menuItemId, quantity: Number(i.quantity) || 0, note: i.note ?? null })),
    // No totals: estimated from the menu cache when the screens ask (orderQueue.ts listPendingOrders).
  };
});
