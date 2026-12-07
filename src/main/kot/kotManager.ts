import { db, offline } from '../data';
import { listPendingOrders, printQueuedKot } from '../sync/orderQueue';
import { isPendingId, withPendingKots, withPendingUnprintedKots } from '../sync/pendingOrdersCore';
import { moveKotItemsOrQueue, noteBoardForActions, queuedActions } from '../sync/orderActions';
import { pendingRequestId, withActionsOnBoard } from '../sync/orderActionsCore';
import { orderManager } from '../orderManager';
import { printQueue } from '../printQueueManager';
import { PRINT_KOT_ONLY, type KotBoard, type KotWorkflow, type UnprintedKot } from '../../shared/types';

/**
 * kotManager.ts: the KDS board (was the KOT board) and its workflow settings. Who may view / move /
 * configure is enforced in the database (kot.view, kot.move, kot.manage);
 * checks here only give friendlier messages.
 */

/**
 * The KDS board. Offline it is the last copy saved on this computer; orders
 * still in this computer's queue are added to the first step, marked not
 * synced (docs/ORDER_QUEUE.md "Queued orders on the screens").
 */
export async function getKotBoard(userId:string): Promise<KotBoard> {
  let board: KotBoard;
    try {
      board = await db.kots.getBoard(userId);
      // A saved copy carries the time it was read: the board's clock is this computer's while offline.
      if (offline.monitor.isOffline()) board = { ...board, now: new Date().toISOString() };
    } catch (err) {
      const pending = offline.monitor.isOffline() ? await listPendingOrders() : [];
      if (pending.length === 0) throw err;
      board = await boardFromWorkflow(); // no saved copy yet: the steps from the saved workflow
    }
  // ...and KOT moves made offline that are still waiting to be sent (docs/ORDER_QUEUE.md "Order actions offline").
  const out = withActionsOnBoard(withPendingKots(board, await listPendingOrders()), queuedActions());
  noteBoardForActions(out);
  return out;
}

/** An empty board with the outlet's steps (from the saved workflow), for the queued orders when no board copy exists. */
async function boardFromWorkflow(): Promise<KotBoard> {
  const w = await db.kots.getWorkflow();
  const steps = w.steps.filter((s) => s.id);
  const start = Math.max(steps.findIndex((s) => s.isInitial), 0);
  return {
    now: new Date().toISOString(),
    statuses: steps.map((s, i) => ({
      id: s.id as string,
      code: s.code,
      name: s.name,
      color: s.color,
      actionLabel: s.actionLabel,
      sortOrder: i,
      isInitial: i === 0,
      isFinal: i === steps.length - 1,
      showOnBoard: s.showOnBoard,
    })),
    transitions: [],
    levels: w.levels,
    kots: [],
  };
}

/** reason: given when the card goes to a 'cancelled' step (the board asks why); saved in the activity log. */
export function moveKot(orderId: string, toStatusId: string, fromStatusId: string, userId:string): Promise<void> {
  if (!orderId || !toStatusId || !fromStatusId) throw new Error('Choose the order and the step to move it to.');
  return db.kots.move(orderId, toStatusId, fromStatusId, userId);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checkItemMove(orderId: string, itemIds: string[], toStatusId: string, fromStatusId: string): string[] {
  if (!orderId || !toStatusId || !fromStatusId) throw new Error('Choose the order and the step to move it to.');
  // Dishes of an order still in the queue have ids "pending:<request id>:<line>".
  const pendingOrder = isPendingId(orderId);
  const ids = [...new Set(Array.isArray(itemIds) ? itemIds : [])].filter(
    (id) => typeof id === 'string' && (UUID.test(id) || (pendingOrder && id.startsWith(`${orderId}:`))),
  );
  if (ids.length === 0) throw new Error('Choose the dishes to move.');
  if (ids.length > 200) throw new Error('Too many dishes in one move.');
  return ids;
}

/** KDS board: move only these dishes of the order. The order's card moves when all its live dishes have moved. */
export function moveKotItems(orderId: string, itemIds: string[], toStatusId: string, fromStatusId: string, userId:string): Promise<void> {
  const ids = checkItemMove(orderId, itemIds, toStatusId, fromStatusId);
  return moveKotItemsOrQueue(orderId, ids, toStatusId, fromStatusId, userId);
  //return db.kots.moveItems(orderId, ids, toStatusId, fromStatusId, userId);
}

export function getKotWorkflow(): Promise<KotWorkflow> {
  return db.kots.getWorkflow();
}

export function saveKotWorkflow(w: KotWorkflow): Promise<void> {
  if (!w || !Array.isArray(w.steps) || !Array.isArray(w.levels)) throw new Error('Nothing to save.');
  if (w.steps.length < 2) throw new Error('A workflow needs at least 2 steps.');
  for (const s of w.steps) {
    if (!s.name?.trim()) throw new Error('Every step needs a name.');
  }
  const starts = w.steps.filter((s) => s.isInitial).length;
  if (starts > 1) throw new Error('Only one step can be the starting step.');
  if (w.steps[w.steps.length - 1].isInitial) throw new Error('The last step cannot be the starting step.');
  return db.kots.saveWorkflow(w);
}

/**
 * The Unprinted KOTs page. Online: the database's list. Offline: the last copy
 * saved on this computer (marked waitsForConnection, since printing those needs
 * the database), or nothing when there is no copy. Either way the orders still
 * in this computer's queue whose KOT has not printed are added
 * (docs/ORDER_QUEUE.md "Unprinted KOTs offline").
 */
export async function getUnprintedKots(): Promise<UnprintedKot[]> {
  let rows: UnprintedKot[];
  try {
    rows = await db.orders.listUnprintedKots();
  } catch (err) {
    if (!offline.monitor.isOffline()) throw err;
    rows = [];
  }
  if (offline.monitor.isOffline()) rows = rows.map((r) => ({ ...r, waitsForConnection: true }));
  return withPendingUnprintedKots(rows, await listPendingOrders());
}

/**
 * Manual print from the Unprinted KOTs page. Same path as an Android confirm
 * and the 30-second sweep: shared print queue, then orderManager 'kot', which
 * claims the unprinted items in the database first, so a click can never print
 * the same items twice even if the sweep prints them at the same moment.
 */
export async function printKotNow(orderId: string): Promise<string> {
  if (!orderId) throw new Error('Choose an order to print.');
  const requestId = pendingRequestId(orderId);
  if (requestId) {
    // An order still in this computer's queue: its KOT prints from the queue, no database needed.
    const r = await printQueuedKot(requestId);
    if (!r.ok) throw new Error(r.message);
    return r.message;
  }
  const result = await printQueue.enqueue(() => orderManager.handleIncoming(orderId, 'kot'));
  if (!result.success) throw new Error(result.message || 'Print failed');
  return result.message;
}
