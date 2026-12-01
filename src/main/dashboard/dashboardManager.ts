import { db } from '../data';
import { config } from '../config';
import { noteTableCards } from '../sync/offlineNumbers';
import { orderManager } from '../orderManager';
import { printQueue } from '../printQueueManager';
import { type TableCard, type SavePaymentPayload, type ActiveTakeawayList, DINE_IN_ORDER_TYPE } from '../../shared/types';

/**
 * dashboardManager.ts
 * ---------------------------------------------------------------------------
 * Backs the Dashboard: the Dine-in table cards and their Save / Print bill
 * buttons, and the Takeaway tab. Moved here unchanged on 2026-11-30 from
 * tables/tablesManager.ts (listTables, savePayment) and ordersListManager.ts
 * (listActiveTakeaway, settleTableBill); docs/MODULES.md. Viewing items,
 * editing an order and the duplicate-bill reprint (reprintTableBill) reuse
 * the functions ordersListManager.ts has, because the Orders list uses them too.
 * ---------------------------------------------------------------------------
 */

/**
 * This machine's outlet (OUTLET_ID in .env.local). The database re-checks
 * that the signed-in user belongs to it.
 */
function requireOutletId(): string {
  if (!config.outletId) {
    throw new Error('No outlet is set for this machine. Enter the outlet id on the setup screen.');
  }
  return config.outletId;
}

export async function listTables(): Promise<TableCard[]> {
  const cards = await db.tables.listCards();
  noteTableCards(cards); // running bills and the newest invoice, for temporary numbers offline (docs/ORDER_QUEUE.md)
  return cards;
}

export function savePayment(payload: SavePaymentPayload): Promise<void> {
  return db.tables.savePayment(payload);
}

// One read of open orders for the Dashboard Takeaway tab. A busy outlet has far
// fewer open orders than this; past it the tab says so and points to the Orders list.
const ACTIVE_TAKEAWAY_SCAN = 200;

/**
 * Dashboard Takeaway tab: every open takeaway / pickup / delivery order (anything
 * that is not dine-in), oldest first, with its order number and customer.
 * Uses list_orders (status 'active', the same rows and totals as the Orders list),
 * so no new database function is needed. The customer read is best-effort: the cards still show without it.
 */
export async function listActiveTakeaway(): Promise<ActiveTakeawayList> {
  const result = await db.orderAdmin.listOrders(requireOutletId(), {
    status: 'active',
    page: 1,
    pageSize: ACTIVE_TAKEAWAY_SCAN,
  });
  const rows = result.rows.filter((r) => r.orderType !== DINE_IN_ORDER_TYPE);
  let customers = new Map<
    string,
    { orderNumber: number; customerName: string | null; customerPhone: string | null }
  >();
  try {
    const refs = await db.orderAdmin.listOrderCustomers(rows.map((r) => r.orderId));
    customers = new Map(refs.map((c) => [c.orderId, c]));
  } catch (err) {
    console.warn(
      '[takeaway] could not read customer names:',
      err instanceof Error ? err.message : err,
    );
  }
  const orders = rows
    .map((r) => {
      const c = customers.get(r.orderId);
      return {
        ...r,
        orderNumber: String(c?.orderNumber) ?? null,
        customerName: c?.customerName ?? null,
        customerPhone: c?.customerPhone ?? null,
      };
    })
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  return {
    orders,
    truncated:
      result.rows.length >= ACTIVE_TAKEAWAY_SCAN && result.totalRows > ACTIVE_TAKEAWAY_SCAN,
  };
}

/**
 * Table Dashboard's Print bill on an Ordered (active) table card. Reuses the
 * phone's settle (orderManager.handleIncoming 'settle'): prints the whole
 * table batch as one bill, marks it printed, then marks the orders completed
 * so the card shows Occupied with payment pending. Already-settled orders
 * print nothing (use reprintTableBill for a duplicate).
 */
export async function settleTableBill(orderId: string): Promise<void> {
  const result = await printQueue.enqueue(() => orderManager.handleIncoming(orderId, 'settle'));
  if (!result.success) throw new Error(result.message);
}
