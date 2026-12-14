/**
 * recentOrders.ts
 * ---------------------------------------------------------------------------
 * Orders placed just before going offline (2026-12-12, docs/ORDER_QUEUE.md
 * "Orders placed just before going offline"; rules in recentOrdersCore.ts).
 * Every order this computer places is remembered for 2 days in the local
 * database (meta `recent_placed_orders`; in memory where it is not
 * available), and the offline wrapper tells this file which copies the
 * database answered after it was placed. The screens add the placed orders
 * a copy lacks: `recentFor(repo, method, args)` with the same arguments as
 * the read.
 * ---------------------------------------------------------------------------
 */
import { offline, announceLocalChange } from '../data';
import { addRecent, markSeen, parseRecentOrders, pruneRecent, unseenBy, type RecentOrder } from './recentOrdersCore';

const META_KEY = 'recent_placed_orders';
/** The copies whose screens add placed orders (the others never show them). */
const WATCHED = new Set([
  'tables.listCards',
  'tables.listManaged',
  'orderAdmin.listOrders',
  'orderAdmin.listInvoiceOrders',
]);

let memory: RecentOrder[] = [];
let cached: RecentOrder[] | null = null;

function read(): RecentOrder[] {
  if (cached) return cached;
  const local = offline.getStore();
  let list = memory;
  if (local) {
    try {
      list = parseRecentOrders(local.getMeta(META_KEY));
    } catch {
      list = memory;
    }
  }
  cached = pruneRecent(list, new Date());
  return cached;
}

function write(list: RecentOrder[]): void {
  cached = list;
  memory = list;
  try {
    offline.getStore()?.setMeta(META_KEY, JSON.stringify(list));
  } catch (err) {
    console.error('[recentOrders] could not save the placed orders:', err instanceof Error ? err.message : err);
  }
}

/**
 * Copies the database answered in the last few minutes, with when the read started: a read that started after
 * an order was placed (while its details were still being put together) already has it.
 */
const freshReads = new Map<string, string>();
const FRESH_READS_MAX = 300;

/** A placed order (from the order queue's onDone, `placedAt` = when the database answered). The screens reload. */
export function rememberPlacedOrder(r: Omit<RecentOrder, 'seen'>): void {
  const at = Date.parse(r.placedAt);
  const seen = [...freshReads.entries()].filter(([, startedAt]) => Date.parse(startedAt) >= at).map(([key]) => key);
  write(addRecent(read(), { ...r, seen }, new Date()));
  announceLocalChange(['orders', 'tables']);
}

/** Call once at start-up: the offline wrapper reports each copy the database answered. */
export function startRecentOrders(): void {
  cached = null; // the local database may have opened since the last read
  offline.facade.onFreshRead((repo, method, key, startedAt) => {
    if (!WATCHED.has(`${repo}.${method}`)) return;
    freshReads.delete(key);
    freshReads.set(key, startedAt);
    if (freshReads.size > FRESH_READS_MAX) freshReads.delete(freshReads.keys().next().value as string);
    const list = read();
    if (list.length === 0) return;
    const next = markSeen(list, key, startedAt);
    if (next) write(next);
  });
}

/** The placed orders the copy of this read (same arguments) does not have yet. */
export function recentFor(repo: string, method: string, args: unknown[]): RecentOrder[] {
  const list = read();
  if (list.length === 0) return [];
  return unseenBy(list, offline.facade.copyKey(repo, method, args));
}

/** Placed orders by order id (any copy), for Print Bill offline. */
export function recentByIds(ids: string[]): RecentOrder[] {
  const want = new Set(ids);
  return read().filter((r) => want.has(r.orderId));
}
