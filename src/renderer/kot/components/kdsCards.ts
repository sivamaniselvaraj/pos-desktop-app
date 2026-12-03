import { DINE_IN_ORDER_TYPE, type KotBoard, type KotCard, type KotCardItem, type KotStatus } from '@shared/types';
import type { PendingSyncMark } from '@shared/orderQueueTypes';

/**
 * KDS board helpers (docs/KDS_BOARD.md, "Redrawing: only what changed"). No React
 * here, so the live-update reuse can be tested in plain Node (tests/live/kdsCards.test.ts).
 */

export const isDine = (k: KotCard) => k.orderType === DINE_IN_ORDER_TYPE;
export const isLive = (it: KotCardItem) => !it.isDeleted && it.statusCode !== 'cancelled';

/** The workflow as lookups. Built once per workflow change, so its identity is stable across reloads. */
export interface KdsFlow {
  byId: Map<string, KotStatus>;
  byCode: Map<string, KotStatus>;
  transitions: KotBoard['transitions'];
}

export function makeFlow(statuses: KotStatus[], transitions: KotBoard['transitions']): KdsFlow {
  return {
    byId: new Map(statuses.map((s) => [s.id, s])),
    byCode: new Map(statuses.map((s) => [s.code, s])),
    transitions,
  };
}

/** The next step forward from a step (an allowed transition, never 'cancelled'). */
export function forwardOf(flow: KdsFlow, statusId: string | null): KotStatus | undefined {
  const cur = statusId ? flow.byId.get(statusId) : undefined;
  if (!cur) return undefined;
  return flow.transitions
    .filter((t) => t.from === cur.id)
    .map((t) => flow.byId.get(t.to))
    .filter((s): s is KotStatus => !!s && s.code !== 'cancelled' && s.sortOrder > cur.sortOrder)
    .sort((a, b) => a.sortOrder - b.sortOrder)[0];
}

export function backsOf(flow: KdsFlow, statusId: string): KotStatus[] {
  const cur = flow.byId.get(statusId);
  if (!cur) return [];
  return flow.transitions
    .filter((t) => t.from === cur.id)
    .map((t) => flow.byId.get(t.to))
    .filter((s): s is KotStatus => !!s && s.code !== 'cancelled' && s.sortOrder < cur.sortOrder)
    .sort((a, b) => b.sortOrder - a.sortOrder);
}

export function stepOfItem(flow: KdsFlow, it: KotCardItem, k: KotCard): KotStatus | undefined {
  return (
    (it.statusId ? flow.byId.get(it.statusId) : undefined) ??
    flow.byCode.get(it.statusCode) ??
    flow.byId.get(k.statusId)
  );
}

function sameItem(a: KotCardItem, b: KotCardItem): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.quantity === b.quantity &&
    a.note === b.note &&
    a.isDeleted === b.isDeleted &&
    a.statusId === b.statusId &&
    a.statusCode === b.statusCode
  );
}

function samePending(a: PendingSyncMark | undefined, b: PendingSyncMark | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.requestId === b.requestId &&
    a.ref === b.ref &&
    a.invoiceRef === b.invoiceRef &&
    a.state === b.state &&
    a.waitingForConnection === b.waitingForConnection &&
    a.total === b.total
  );
}

/** True when every field a card shows (or acts on) is the same, its dishes and queue mark included. */
export function sameKotCard(a: KotCard, b: KotCard): boolean {
  if (
    a.id !== b.id ||
    a.statusId !== b.statusId ||
    a.createdAt !== b.createdAt ||
    a.orderId !== b.orderId ||
    a.orderNumber !== b.orderNumber ||
    a.orderType !== b.orderType ||
    a.tableNumber !== b.tableNumber ||
    a.customerName !== b.customerName ||
    a.notes !== b.notes ||
    a.floor !== b.floor ||
    a.kotNo !== b.kotNo ||
    a.kotCount !== b.kotCount ||
    a.items.length !== b.items.length ||
    !samePending(a.pendingSync, b.pendingSync)
  ) {
    return false;
  }
  for (let i = 0; i < a.items.length; i++) if (!sameItem(a.items[i], b.items[i])) return false;
  return true;
}

/** Workflow parts (steps, moves, colour levels) are small: compare them as JSON. */
function sameJson<T>(a: T, b: T): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Live updates and reloads: keep the old object for every card that did not
 * change, so its memoized KotCardView does not re-render, and keep the old
 * workflow arrays when they did not change, so the flow lookups (and with them
 * every card) stay the same. When nothing changed at all the old board itself is
 * returned and React skips the render. `now` alone never counts as a change (the
 * page keeps the clock offset in a ref).
 */
export function reuseBoard(prev: KotBoard | null, next: KotBoard): KotBoard {
  if (!prev) return next;
  const statuses = sameJson(prev.statuses, next.statuses) ? prev.statuses : next.statuses;
  const transitions = sameJson(prev.transitions, next.transitions)
    ? prev.transitions
    : next.transitions;
  const levels = sameJson(prev.levels, next.levels) ? prev.levels : next.levels;
  const old = new Map<string, KotCard>();
  for (const k of prev.kots) old.set(k.id, k);
  let allSame = prev.kots.length === next.kots.length;
  const kots = next.kots.map((k, i) => {
    const o = old.get(k.id);
    const keep = o && sameKotCard(o, k) ? o : k;
    if (allSame && keep !== prev.kots[i]) allSame = false;
    return keep;
  });
  if (
    allSame &&
    statuses === prev.statuses &&
    transitions === prev.transitions &&
    levels === prev.levels
  )
    return prev;
  return { now: next.now, statuses, transitions, levels, kots: allSame ? prev.kots : kots };
}
