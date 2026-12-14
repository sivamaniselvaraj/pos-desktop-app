import { PENDING_ORDER_PREFIX } from '../../shared/orderQueueTypes';

/**
 * takeawayBillCore.ts
 * ---------------------------------------------------------------------------
 * The rules for printing a takeaway (pickup) order's bill together with its
 * KOT when the order goes through the order queue (docs/ORDER_QUEUE.md,
 * "Takeaway bill with the KOT"). No I/O, so it is tested in
 * tests/queue/takeawayBill.test.ts; takeawayBill.ts does the printing.
 *
 * The bill must print once per order, whichever way it goes:
 *  - placed online: KOT, then the bill (printed online, is_printed set);
 *  - waiting in the queue (offline, or the database slow): the offline KOT,
 *    then the bill printed here from the queue (a `bill` action, not
 *    completed, queued behind the order, docs/OFFLINE_BILLS.md);
 *  - waiting, then placed later: nothing more prints when it is placed.
 * ---------------------------------------------------------------------------
 */

/** Only takeaway (pickup) orders print their bill with the KOT; dine-in stays as it was. */
export function billPrintsWithKot(orderType: string | null | undefined): boolean {
  return orderType === 'pickup' || orderType === 'takeaway';
}

export interface TakeawayBillState {
  /** The queue request id of the order. */
  requestId: string;
  /** The order's real id once placed (absent while it waits in the queue). */
  orderId?: string | null;
  /** Order ids on bills printed here and still waiting in the queue (billPrintedBy(queuedActions())). */
  billedIds: ReadonlySet<string>;
  /** Request ids whose takeaway bill is printing or printed in this run. */
  started: ReadonlySet<string>;
  /** The database says its bill already printed (orders.is_printed); unknown while it waits. */
  isPrinted?: boolean;
}

/**
 * Whether the takeaway bill still has to print: not when it printed (or is
 * printing) in this run, not when a bill printed here for it is waiting in the
 * queue (by its queued id `pending:<request id>` or its real id), and not when
 * the database already has it printed. A resend, a restart or a second
 * Print KOT therefore never prints the bill twice.
 */
export function takeawayBillDue(s: TakeawayBillState): boolean {
  if (s.started.has(s.requestId)) return false;
  if (s.billedIds.has(`${PENDING_ORDER_PREFIX}${s.requestId}`)) return false;
  if (s.orderId && s.billedIds.has(s.orderId)) return false;
  if (s.isPrinted === true) return false;
  return true;
}
