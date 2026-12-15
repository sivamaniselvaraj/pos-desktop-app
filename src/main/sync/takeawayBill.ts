/**
 * takeawayBill.ts
 * ---------------------------------------------------------------------------
 * A takeaway (pickup) order sent through the order queue prints its bill
 * (invoice) together with its KOT: the KOT first, then the bill
 * (docs/ORDER_QUEUE.md, "Takeaway bill with the KOT"). Dine-in orders are not
 * touched. The existing bill paths are reused:
 *
 *  - placed online: the bill prints from the database like the Orders list's
 *    Print (`printOneBill` in ordersListManager.ts: print queue, bill
 *    printers, journal, is_printed), right after the order's KOT;
 *  - still waiting in the queue (offline, or the database slow): right after
 *    the offline KOT, the bill prints here from the queue like the Takeaway
 *    tab's Print Bill on a queued card (`reprintOrderHere`,
 *    docs/OFFLINE_BILLS.md), with its temporary numbers, and a `bill` action
 *    (printed, not completed) is queued behind the order.
 *
 * Never twice (takeawayBillCore.takeawayBillDue): not when it started in this
 * run, not when a bill printed here for it is still waiting in the queue
 * (survives a restart), not when the database already has it printed. So the
 * order placed later, a resend after a lost reply, a restart or a second
 * Print KOT prints no second bill.
 * ---------------------------------------------------------------------------
 */
import { printQueue } from '../printers/printQueueManager';
import { orderManager } from '../orderManager';
import { PENDING_ORDER_PREFIX } from '../../shared/orderQueueTypes';
import { listPendingOrders, placedOrderId } from './orderQueue';
import { queuedActions } from './orderActions';
import { billPrintedBy } from './orderActionsCore';
import { reprintOrderHere } from './offlineBills';
import { takeawayBillDue } from './takeawayBillCore';

/** Request ids whose takeaway bill is printing or printed in this run. */
const started = new Set<string>();

function due(requestId: string, orderId?: string): boolean {
  return takeawayBillDue({ requestId, orderId, billedIds: billPrintedBy(queuedActions()), started });
}

/**
 * Right after the offline KOT of a takeaway order still in the queue printed
 * (printQueuedKot): its bill, from the queue. Answers a note for the screen,
 * or null when nothing was printed. Throws when the bill did not print (the
 * KOT did); it then prints once the order is placed, or with Print Bill.
 */
export async function printQueuedTakeawayBill(requestId: string): Promise<string | null> {
  if (!due(requestId)) return null;
  started.add(requestId);
  try {
    if (!(await listPendingOrders()).some((p) => p.requestId === requestId)) {
      // Placed meanwhile (its sender saw `started` and left the bill to us): print it the placed way.
      // Gone for another reason (cancelled while it waited, refused): no bill.
      started.delete(requestId);
      const orderId = placedOrderId(requestId);
      if (orderId) printPlacedTakeawayBill(orderId, requestId, false);
      return null;
    }
    await reprintOrderHere(`${PENDING_ORDER_PREFIX}${requestId}`);
    return 'Bill printed.';
  } catch (err) {
    started.delete(requestId);
    throw err;
  }
}

/**
 * A takeaway order the database has just placed (orderPlacement.ts): its KOT
 * (`withKot`: New order's, which otherwise waits for the 30-second sweep; a
 * phone's KOT is already in the print queue), then its bill, in the print
 * queue in that order. In the background: the sender does not wait for the
 * printer. A failure is logged; Print Bill on the Takeaway tab still works.
 */
export function printPlacedTakeawayBill(orderId: string, requestId: string, withKot: boolean = false): void {
  if (!due(requestId, orderId)) return;
  started.add(requestId);
  if (withKot) {
    printQueue
      .enqueue(() => orderManager.handleIncoming(orderId, 'kot'))
      .then((r) => {
        if (!r.success) console.warn(`[takeawayBill] KOT for order ${orderId} not printed: ${r.message}`);
      })
      .catch((err) => console.error('[takeawayBill] KOT print failed:', err instanceof Error ? err.message : err));
  }
  printQueue
    .enqueue(() => orderManager.handleIncoming(orderId, 'bill'))
    .then((printed) => {
      if (!printed) console.log(`[takeawayBill] bill of order ${orderId} already printed; not printed again`);
    })
    .catch((err) => {
      started.delete(requestId);
      console.error(`[takeawayBill] bill of order ${orderId} not printed:`, err instanceof Error ? err.message : err);
    });
}
