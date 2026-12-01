import type { OrderSyncEntry, OrderSyncLog } from '../../shared/orderQueueTypes';

/** Order sync history (docs/ORDER_QUEUE.md): the newest 200 entries of the last 2 days. */
export const SYNC_LOG_KEEP = 200;
export const SYNC_LOG_DAYS = 2;

/** Adds an entry (replacing one with the same id), newest first, and drops the old ones. */
export function addSyncEntry(list: OrderSyncEntry[], entry: OrderSyncEntry, now = Date.now()): OrderSyncEntry[] {
  return pruneSyncLog([entry, ...list.filter((e) => e.id !== entry.id)], now);
}

export function pruneSyncLog(list: OrderSyncEntry[], now = Date.now()): OrderSyncEntry[] {
  const cutoff = now - SYNC_LOG_DAYS * 86_400_000;
  return list
    .filter((e) => Date.parse(e.finishedAt) >= cutoff)
    .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt))
    .slice(0, SYNC_LOG_KEEP);
}

export function syncLogView(list: OrderSyncEntry[], now = Date.now()): OrderSyncLog {
  const entries = pruneSyncLog(list, now);
  return { entries, lastPlacedAt: entries.find((e) => e.outcome === 'placed')?.finishedAt ?? null };
}

/** Reads the saved JSON; anything unreadable counts as an empty history. */
export function parseSyncLog(raw: string | null): OrderSyncEntry[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? (v.filter((e) => e && typeof e === 'object' && typeof (e as OrderSyncEntry).id === 'string') as OrderSyncEntry[]) : [];
  } catch {
    return [];
  }
}
