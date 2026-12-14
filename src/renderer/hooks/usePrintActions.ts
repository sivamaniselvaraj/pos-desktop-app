import { DINE_IN_ORDER_TYPE } from "@shared/types";

type Notify = (type: 'success' | 'error', text: string) => void;

/** What a KOT print reported: never thrown, so a screen shows it its own way. */
export interface PrintResult {
  ok: boolean;
  message: string;
}

/**
 * The screens' print buttons, in one place (docs/PRINTERS.md, Shared print
 * handlers). Every print still goes through the main process (`printQueue`,
 * the printer list, the journal and, offline or with the queue busy,
 * `sync/offlineBills.ts` and the order queue); these helpers only pick the IPC
 * call and turn its answer into the messages the screens already showed.
 *
 * - Bills: `printBill` (dine-in reprints the whole table bill, anything else its
 *   own bill), `settleTableBill` (Dashboard Print on a running table).
 * - KOTs: `printKot` (Unprinted KOTs page, red KOT banner) and `printQueuedKot`
 *   (Order sync page, header pill) answer `{ ok, message }` and never throw.
 * - `usePrintActions(notify, onBusy)`: the bill buttons of the Dashboard tables
 *   tab, the Takeaway tab and the Orders list (busy key, success or error
 *   message, never throws).
 */

/** The text a failed print shows: the error's message, else `fallback`. */
export function printErrorText(err: unknown, fallback = 'Print failed'): string {
  return err instanceof Error ? err.message : fallback;
}

/** Drops Electron's "Error invoking remote method '…': Error: " in front of a main-process error. */
export function withoutIpcPrefix(message: string): string {
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

/**
 * Print (or reprint) an order's bill. Dine-in always prints the whole current
 * table bill (`reprintTableBill` finds the table's batch from any one order id
 * and prints a single order when the table has only one); takeaway and pickup
 * print the order's own bill. The first print is the bill, a later one says
 * DUPLICATE BILL.
 */
export function printBill(orderId: string, orderType: string | null | undefined): Promise<void> {
  return orderType === DINE_IN_ORDER_TYPE ? window.api.reprintTableBill(orderId) : window.api.reprintOrder(orderId);
}

/**
 * Print Bill on a running dine-in table: same as the phone's Settle. Prints the
 * whole table batch as one bill and marks the orders completed (payment
 * pending). Answers the main process's note, if any.
 */
export function settleTableBill(orderId: string): Promise<string | void> {
  return window.api.settleTableBill(orderId);
}

/**
 * Print an order's KOT now (claim, print, stamp in the main process; an order
 * still in the queue prints from the queue). Never throws.
 */
export async function printKot(orderId: string): Promise<PrintResult> {
  try {
    return { ok: true, message: await window.api.printKotNow(orderId) };
  } catch (err) {
    return { ok: false, message: printErrorText(err) };
  }
}

/** Print the KOT of an order still in this computer's order queue. Never throws. */
export function printQueuedKot(id: string): Promise<PrintResult> {
  return window.api
    .printQueuedKot(id)
    .catch((e: unknown) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
}

/**
 * Bill buttons with the screen's busy marker and message. `onBusy(key)` is
 * called before the print and `onBusy(null)` after it; each handler answers
 * whether the print worked and never throws, so the screen can reload after it
 * either way.
 */
export function usePrintActions(notify: Notify, onBusy?: (key: string | null) => void) {
  async function run(key: string, job: () => Promise<string>): Promise<boolean> {
    try {
      onBusy?.(key);
      notify('success', await job());
      return true;
    } catch (err) {
      notify('error', printErrorText(err));
      return false;
    } finally {
      onBusy?.(null);
    }
  }

  /** Print or reprint a bill (`printBill`), then show `successText`. */
  function handlePrintBill(
    key: string,
    orderId: string,
    orderType: string | null | undefined,
    successText: string,
  ): Promise<boolean> {
    return run(key, async () => {
      await printBill(orderId, orderType);
      return successText;
    });
  }

  /** Settle a running table (`settleTableBill`), then show the note or `successText(note)`. */
  function handleSettleTableBill(
    key: string,
    orderId: string,
    successText: (note: string | void) => string,
  ): Promise<boolean> {
    return run(key, async () => successText(await settleTableBill(orderId)));
  }

  return { handlePrintBill, handleSettleTableBill };
}
