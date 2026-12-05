/**
 * offlineNumbersCore.ts
 * ---------------------------------------------------------------------------
 * Temporary numbers for orders taken while the database cannot be reached
 * (docs/ORDER_QUEUE.md, "Temporary numbers"). No Electron or database import,
 * so it is tested on its own (npm run test:queue).
 *
 * While online the desktop keeps the outlet's last order number and last
 * invoice number. An order that has to wait gets the next ones, marked
 * "off-": off-119, off-2026-11-30-00044, then off-120 and so on. They are
 * printed on its KOT and shown on screen; when the order reaches the
 * database it gets its final numbers at once (they may differ: another
 * computer or phone may have taken numbers meanwhile), and the database keeps
 * the temporary ones beside them (orders.offline_order_ref / offline_invoice_ref).
 *
 * A dine-in round joins its table's bill: the invoice of a round already
 * waiting for that table, else the table's running bill from the last tables
 * read (a real invoice number, which the database will also give it).
 * ---------------------------------------------------------------------------
 */
import { DINE_IN_ORDER_TYPE } from '../../shared/types';
import type { OfflineRefs } from './orderQueueCore';

export const OFFLINE_PREFIX = 'off-';

export interface LastNumbers {
  orderNumber: number | null;
  invoiceNumber: string | null;
  /** Temporary order numbers handed out since these were read. */
  issued: number;
  /** Temporary invoice numbers handed out since then (a round joining a bill takes none). */
  invoicesIssued: number;
}

/** Keeps the newer of two invoice numbers (YYYY-MM-DD-NNNNN sorts as text). */
export function newerInvoice(a: string | null, b: string | null | undefined): string | null {
  if (!b) return a;
  if (!a) return b;
  return b > a ? b : a;
}

/**
 * Takes in numbers the database gave (a placed order, or the last-numbers
 * read). Moving forward starts the temporary count again from them.
 */
export function noteNumbers(
  s: LastNumbers,
  n: { orderNumber?: number | null; invoiceNumber?: string | null },
): LastNumbers {
  const order = n.orderNumber != null && (s.orderNumber == null || n.orderNumber > s.orderNumber) ? n.orderNumber : s.orderNumber;
  const invoice = newerInvoice(s.invoiceNumber, n.invoiceNumber ?? null);
  const moved = order !== s.orderNumber || invoice !== s.invoiceNumber;
  return moved ? { orderNumber: order, invoiceNumber: invoice, issued: 0, invoicesIssued: 0 } : s;
}

function localDate(d: Date): string {
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The next temporary invoice: today's date and the running count after the last invoice ("off-2026-11-30-00044"). */
export function nextInvoiceRef(last: string | null, step: number, today: Date): string {
  const m = last ? /-(\d+)$/.exec(last) : null;
  const width = m ? Math.max(5, m[1].length) : 5;
  const seq = (m ? Number(m[1]) : 0) + step;
  return `${OFFLINE_PREFIX}${localDate(today)}-${String(seq).padStart(width, '0')}`;
}

export interface AllocateInput {
  orderType: 'dine_in' | 'pickup' | 'takeaway';
  tableId: string | null;
  /** Orders already waiting with temporary numbers (oldest first). */
  waiting: { tableId: string | null; orderType: string; offlineInvoiceRef: string | null }[];
  /** Table id -> invoice of its running bill (not printed yet), from the last tables read. */
  runningInvoices: ReadonlyMap<string, string>;
  /**
   * Bills printed (closed) on this computer while offline (docs/OFFLINE_BILLS.md):
   * a printed bill takes no new rounds, so a round after it starts a new bill.
   */
  closedInvoices?: ReadonlySet<string>;
  today: Date;
}

/** Gives the next temporary numbers and the new state. */
export function allocate(s: LastNumbers, a: AllocateInput): { refs: OfflineRefs; state: LastNumbers } {
  const step = s.issued + 1;
  const orderRef = `${OFFLINE_PREFIX}${(s.orderNumber ?? 0) + step}`;
  let invoiceRef: string | null = null;
  if (a.orderType === DINE_IN_ORDER_TYPE && a.tableId) {
    // The table's bill: a round already waiting for it, else its running bill.
    // A bill printed offline is closed: it takes no new rounds (docs/OFFLINE_BILLS.md).
    const open = (inv: string | null | undefined) => (inv && !a.closedInvoices?.has(inv) ? inv : null);
    const sameTable = a.waiting.find(
      (w) => w.orderType === DINE_IN_ORDER_TYPE && w.tableId === a.tableId && open(w.offlineInvoiceRef),
    );
    invoiceRef = sameTable?.offlineInvoiceRef ?? open(a.runningInvoices.get(a.tableId)) ?? null;
  }
  // A new bill takes the next invoice number; joining a bill does not use one up.
  let invoicesIssued = s.invoicesIssued;
  if (!invoiceRef) {
    invoicesIssued += 1;
    invoiceRef = nextInvoiceRef(s.invoiceNumber, invoicesIssued, a.today);
  }
  return { refs: { orderRef, invoiceRef }, state: { ...s, issued: step, invoicesIssued } };
}
