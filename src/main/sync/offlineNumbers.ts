/**
 * offlineNumbers.ts
 * ---------------------------------------------------------------------------
 * Keeps the outlet's last order and invoice numbers while online (after every
 * placed order, every refresh of the offline copy and every tables read) and
 * gives temporary "off-" numbers to an order that has to wait in the order
 * queue (rules in offlineNumbersCore.ts, docs/ORDER_QUEUE.md). Kept in the
 * local database's meta table, so a restart while offline counts on.
 * ---------------------------------------------------------------------------
 */
import { db, offline } from '../data';
import type { TableCard } from '../../shared/types';
import type { OfflineRefs } from './orderQueueCore';
import { allocate, noteNumbers, type AllocateInput, type LastNumbers } from './offlineNumbersCore';

const META_KEY = 'order_queue_last_numbers';
let memory: LastNumbers = { orderNumber: null, invoiceNumber: null, issued: 0, invoicesIssued: 0 };
let loaded = false;
/** Table id -> invoice of its running (not yet printed) bill, from the last tables read. */
const runningInvoices = new Map<string, string>();

function load(): LastNumbers {
  if (loaded) return memory;
  loaded = true;
  try {
    const raw = offline.getStore()?.getMeta(META_KEY);
    if (raw) memory = { ...memory, ...(JSON.parse(raw) as Partial<LastNumbers>) };
  } catch (err) {
    console.error('[offlineNumbers] could not read the saved numbers:', err instanceof Error ? err.message : err);
  }
  return memory;
}

function save(next: LastNumbers): void {
  memory = next;
  try {
    offline.getStore()?.setMeta(META_KEY, JSON.stringify(next));
  } catch (err) {
    console.error('[offlineNumbers] could not save the numbers:', err instanceof Error ? err.message : err);
  }
}

/** Numbers the database just gave an order (or the last-numbers read). */
export function noteLastNumbers(n: { orderNumber?: number | null; invoiceNumber?: string | null }): void {
  const cur = load();
  const next = noteNumbers(cur, n);
  if (next !== cur) save(next);
}

/** Reads the outlet's last numbers from the database (on each refresh of the offline copy). Never throws. */
export async function refreshLastNumbers(): Promise<void> {
  try {
    noteLastNumbers(await db.orderEntry.getLastNumbers());
  } catch (err) {
    console.warn('[offlineNumbers] could not read the last numbers:', err instanceof Error ? err.message : err);
  }
}

/** The running bill of each table, from a tables read (Dashboard or phones), for a round that joins it offline. */
export function noteTableCards(cards: TableCard[]): void {
  runningInvoices.clear();
  for (const c of cards) {
    if (c.cardStatus === 'active' && c.orderStatus !== 'completed' && c.invoiceNumber) {
      runningInvoices.set(c.tableId, c.invoiceNumber);
    }
  }
  // The newest invoice on the tiles is a last-known number too.
  let newest: string | null = null;
  for (const c of cards) if (c.invoiceNumber && (!newest || c.invoiceNumber > newest)) newest = c.invoiceNumber;
  if (newest) noteLastNumbers({ invoiceNumber: newest });
}

/** The next temporary numbers for a waiting order. */
export function allocateOfflineRefs(a: Omit<AllocateInput, 'runningInvoices' | 'today'>): OfflineRefs {
  // a.closedInvoices: bills printed offline and not sent yet (orderQueue.refsFor).
  const { refs, state } = allocate(load(), { ...a, runningInvoices, today: new Date() });
  save(state);
  return refs;
}
