import { memo } from 'react';
import type { TableCard } from '@shared/types';
import { Icon } from '../components/Icon';
import { ElapsedMinutes } from './ElapsedMinutes';
import { formatMoney as formatCurrency, displayInvoiceNumber } from '../lib/format';
import styles from './styles/TableDashboard.module.css';

function startedAt(createdAt: string | undefined): string {
  if (!createdAt) return '';
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

/** Seat dots in the tile's left column; more seats show as "+N" below them. */
const MAX_SEAT_DOTS = 8;

function statusOf(t: TableCard): { key: string; label: string } {
  if (t.cardStatus === 'active') return { key: 'active', label: 'Ordered' };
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
  /** Seats, from the Tables page (0 = not set). */
  capacity: number;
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
  capacity: cap,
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
  const showPay = table.cardStatus === 'completed' && !table.paymentRecorded && canRecordPayment;
  const seatsShown = Math.min(cap, MAX_SEAT_DOTS);
  return (
    <div className={`${styles.card} ${styles[st.key] ?? ''}`}>
      {cap > 0 ? (
        <div className={styles.seatRail} title={`${cap} seats`} aria-label={`${cap} seats`}>
          {Array.from({ length: seatsShown }, (_, i) => (
              <i
                key={i}
                className={`${styles.seat} ${table.cardStatus !== 'available' ? styles.seatTaken : ''}`}
              />
            ))}
          {cap > MAX_SEAT_DOTS && <span className={styles.seatMore}>+{cap - MAX_SEAT_DOTS}</span>}
          </div>
      ) : (
        <span className={styles.accent} />
        )}
      <div className={styles.cardBody}>
        <div className={styles.cardTopRow}>
          <span className={styles.cardStatus} title={st.label}>
            {st.label}
          </span>
        {pending.length > 0 && (
            <span
              className={`${styles.syncIcon} ${failed ? styles.syncFailed : ''}`}
              title={`${pendingText}. Saved on this computer, not in the database yet: ${pending.map((p) => p.ref).join(', ')}. The bill prints here now; it is sent to the database after them.`}
              aria-label={pendingText}
            >
              <Icon name="refresh" size={14} />
            </span>
          )}
          <span className={styles.cardName}>{table.tableNumber}</span>
        </div>
        {table.cardStatus !== 'available' && (
          <div className={styles.cardInfo}>
            {showBillNo && table.invoiceNumber && (
              <div className={styles.cardTime}>Bill {displayInvoiceNumber(table.invoiceNumber)}</div>
            )}
          <div className={styles.cardTime}>
            {startedAt(table.orderCreatedAt)}
            <ElapsedMinutes createdAt={table.orderCreatedAt} />
            </div>
            <div className={styles.cardAmount}>
              {pending.length > 0 ? '≈ ' : ''}
              {formatCurrency(table.orderTotalAmount ?? 0)}
            </div>
          </div>
        )}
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
