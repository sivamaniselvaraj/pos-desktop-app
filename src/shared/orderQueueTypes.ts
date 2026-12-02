/**
 * Order queue (docs/ORDER_QUEUE.md): what the screens see of the order
 * requests saved on this computer that are waiting to reach the database.
 */
export type OrderQueueJobState = 'waiting' | 'sending' | 'retrying' | 'failed';

export interface OrderQueueJobView {
  /** The request id (also kept with the order in the database). */
  id: string;
  /** 'pos': New order on this computer; 'phone': a waiter's phone; 'action': a KOT move or Complete made offline. */
  kind: 'pos' | 'phone' | 'action';
  /** e.g. "Table 4 · 3 items" or "Pickup · Asha · 2 items". */
  label: string;
  state: OrderQueueJobState;
  /** Sends tried so far. */
  attempts: number;
  lastError: string | null;
  createdAt: string;
  /** Seconds to the next try, while retrying. */
  retryInSeconds: number | null;
  /** Printed on its KOT while it waits: its temporary order number ("off-118"), else "Q-7F3C". */
  ref: string;
  /** Temporary numbers given while it waited offline; the final ones come when it is placed. */
  offlineOrderRef: string | null;
  offlineInvoiceRef: string | null;
  /** Its KOT was printed on this computer while it waited. */
  kotPrinted: boolean;
  /** The computer is offline: it is not being tried, and goes as soon as the connection is back. */
  waitingForConnection: boolean;
}

/**
 * An order still in this computer's queue, shown on the Orders list, the
 * Dashboard and the KDS board before it reaches the database
 * (docs/ORDER_QUEUE.md "Queued orders on the screens"). Such rows and cards
 * are read-only: they have no order id yet.
 */
export interface PendingSyncMark {
  /** The request id (the queue's id). */
  requestId: string;
  /** Its temporary order number ("off-118") or queue reference ("Q-7F3C"). */
  ref: string;
  /** Its temporary bill number, if it was given one. */
  invoiceRef: string | null;
  state: OrderQueueJobState;
  /** The computer is offline: it goes as soon as the connection is back. */
  waitingForConnection: boolean;
  /** Estimated total of this order (the database recalculates it). */
  total: number;
}

/** The id the screens use for a queued order's row or card (never a real order id). */
export const PENDING_ORDER_PREFIX = 'pending:';

export interface OrderQueueStatus {
  /** Oldest first: the order they are sent in. */
  jobs: OrderQueueJobView[];
  updatedAt: string;
}

/** Pushed when a request that the screen stopped waiting for went through or failed. */
export interface OrderQueueEvent {
  id: string;
  kind: 'pos' | 'phone' | 'action';
  label: string;
  outcome: 'placed' | 'failed';
  orderId?: string;
  orderNumber?: number;
  invoiceNumber?: string;
  total?: number;
  discountAmount?: number;
  discountError?: string;
  error?: string;
  /** Its KOT was printed while it waited (marked as printed in the database). */
  kotPrinted?: boolean;
  /** The temporary numbers it had while offline (the final ones are orderNumber / invoiceNumber). */
  offlineOrderRef?: string;
  offlineInvoiceRef?: string;
}

/**
 * One order request that left the queue, for the Order sync page
 * (docs/ORDER_QUEUE.md): placed (with its final numbers) or not placed.
 * Kept on this computer for 2 days (the newest 200).
 */
export interface OrderSyncEntry {
  id: string;
  kind: 'pos' | 'phone' | 'action';
  label: string;
  outcome: 'placed' | 'failed';
  /** offline: it had temporary numbers (placed while the database could not be reached). */
  entryMode: 'online' | 'offline';
  createdAt: string;
  /** When it was placed or given up. */
  finishedAt: string;
  attempts: number;
  orderNumber: number | null;
  invoiceNumber: string | null;
  offlineOrderRef: string | null;
  offlineInvoiceRef: string | null;
  kotPrinted: boolean;
  error: string | null;
}

export interface OrderSyncLog {
  /** Newest first. */
  entries: OrderSyncEntry[];
  /** When the last order reached the database from this computer. */
  lastPlacedAt: string | null;
}

/** Answer of Sync now on the Order sync page. */
export interface OrderSyncNowResult {
  /** The database answered the connection check. */
  online: boolean;
  /** Orders put back in line to send now (waiting, retrying and failed ones). */
  sent: number;
  /** This computer's copy (menu, settings, tables, order cache, last numbers) was read again. */
  refreshed: boolean;
  message: string;
}
