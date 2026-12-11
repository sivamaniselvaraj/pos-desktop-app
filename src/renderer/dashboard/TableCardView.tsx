import { memo } from 'react';
import type { TableCard } from '@shared/types';
import { Icon } from '../components/Icon';
import { ElapsedMinutes } from './ElapsedMinutes';
import { formatMoney as formatCurrency } from '../lib/format';
import styles from './styles/TableDashboard.module.css';

function startedAt(createdAt: string | undefined): string {
  if (!createdAt) return '';
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function statusOf(t: TableCard): { key: string; label: string } {
  if (t.cardStatus === 'active') return { key: 'active', label: 'Running' };
  if (t.cardStatus === 'completed') {
    return t.paymentRecorded
      ? { key: 'settled', label: 'Paid' }
      : { key: 'settled', label: 'Unpaid' };
  }
  return { key: 'available', label: 'Available' };
}

/**
 * One Dashboard Dine-in tile (docs/DASHBOARD_TABLES.md). Memoized: every prop
 * is a plain value or a callback that never changes (useStableCallback in
 * Dashboard.tsx), and unchanged `table` objects are kept across reloads
 * (reuseUnchangedCards), so a live update re-renders only the tiles that changed.
 */
export interface TableCardViewProps {
  table: TableCard;
  /** The table has more than one bill: show "Bill NNNNN ·". */
  showBillNo: boolean;
  /** The table also has a Running bill (no New order button on its printed bill). */
  hasRunningBill: boolean;
  /** A print for this tile is in progress. */
  busy: boolean;
  /** orders.complete: may record a payment. */
  canRecordPayment: boolean;
  /** Undefined when the user may not place orders. */
  onAddItems?: (tableId: string) => void;
  onPrint: (table: TableCard) => void;
  onView: (table: TableCard) => void;
  onPay: (table: TableCard) => void;
}

export const TableCardView = memo(function TableCardView({
  table,
  showBillNo,
  hasRunningBill,
  busy,
  canRecordPayment,
  onAddItems,
  onPrint,
  onView,
  onPay,
}: TableCardViewProps) {
  const st = statusOf(table);
  // Orders for this table still in this computer's queue (docs/ORDER_QUEUE.md).
  const pending = table.pendingOrders ?? [];
  const onlyPending = pending.length > 0 && !table.orderId;
  const pendingText =
    pending.length === 0
      ? ''
      : pending.some((p) => p.state === 'failed')
        ? 'Not placed · see Order sync'
        : `${pending.length === 1 ? '1 order' : `${pending.length} orders`} not synced${pending.some((p) => p.waitingForConnection) ? ' · offline' : ''}`;
  const failed = pending.some((p) => p.state === 'failed');
  // Rounds on this bill: those in the database plus those still in the queue.
  const orderCount = (table.orderIds?.length || (table.orderId ? 1 : 0)) + pending.length;
  const showPay = table.cardStatus === 'completed' && !table.paymentRecorded && canRecordPayment;
  // The tile shows only the table number and buttons; the rest is in its tooltip.
  const tooltip = [
    `Table ${table.tableNumber}: ${st.label}`,
    showBillNo && table.invoiceNumber ? `Bill ${table.invoiceNumber.slice(-5)}` : '',
    table.cardStatus !== 'available' ? `Started ${startedAt(table.orderCreatedAt)}` : '',
    pendingText,
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <div className={`${styles.card} ${styles[st.key] ?? ''}`} title={tooltip}>
      <div className={styles.cardBody}>
        <div className={styles.cardMiddle}>
          <div className={styles.cardName}>{table.tableNumber}</div>
          {table.cardStatus !== 'available' && table.orderCreatedAt && (
          <div className={styles.cardInfo}>
            <div className={styles.cardTime}>
              {pending.length > 0 ? '≈ ' : ''}
              <b>{formatCurrency(table.orderTotalAmount ?? 0)}</b>
            </div>
            <div className={styles.cardTime}>

                {orderCount > 0 && (
                <>
                  <Icon name="orders" size={11} />
                  {orderCount}
                </>
                )}
                <Icon name="timer" size={11} />
                <ElapsedMinutes createdAt={table.orderCreatedAt} plain/>
            </div>
          </div>
        )}
        </div>
      <div className={styles.cardActions}>
        {(table.cardStatus === 'available' || table.cardStatus === 'active') && (
          onAddItems && (
            <button
              className={styles.iconBtn}
              title="Add items (new order)"
              onClick={() => onAddItems(table.tableId)}
            >
              <Icon name="plus" size={16} />
            </button>
          )
        )}
         {table.cardStatus === 'active' && (
          <>
            <button
              className={styles.iconBtn}
              title="Complete and Print Bill"
              onClick={() => onPrint(table)}
              disabled={busy}
            >
              <Icon name="print" size={16} />
            </button>
            </>
            )}
            {!onlyPending  && table.cardStatus === 'active' && (
                <button
                  className={styles.iconBtn}
                  title={pending.length > 0 ? 'View details (synced orders only)' : 'View details'}
                  onClick={() => onView(table)}
                  disabled={busy}
                >
                  <Icon name="view" size={16} />
                </button>
              )}
          {/* {table.cardStatus === 'active' && (
            <button
              className={styles.iconBtn}
              title="View details"
              onClick={() => onView(table)}
              disabled={busy}
            >
              <Icon name="view" size={16} />
            </button>
            )} */}
            {table.cardStatus === 'completed' && !hasRunningBill && onAddItems && (
              <button
                className={styles.iconBtn}
                title="New order (starts a new bill; this bill stays pending)"
                onClick={() => onAddItems(table.tableId)}
                disabled={busy}
              >
                <Icon name="plus" size={16} />
              </button>
            )}
            {showPay && (
              <button
                className={styles.iconBtn}
                title="Record Payment (required to release this table)"
                onClick={() => onPay(table)}
                disabled={busy}
              >
                <Icon name="save" size={16} />
              </button>
        )}
      </div>
    </div>
    </div>
  );
});
