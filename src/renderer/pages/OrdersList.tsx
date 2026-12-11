import { useEffect, useMemo, useRef, useState } from 'react';
import { useScreenTiming } from '../lib/timing';
import { useConfirm } from '../context/ConfirmContext';
import { Toast } from '../components/Toast';
import { Icon } from '../components/Icon';
import { OrderDetailModal } from '../components/OrderDetailModal';
import { useAuth } from '../auth/AuthContext';
import { ApprovalModal } from '../components/ApprovalModal';
import { DiscountModal } from '../components/DiscountModal';
import type {
  OrderListRow,
  OrderListStatus,
  OrderDetailItem,
  EditorApproval,
  OrderDiscountMode,
  OrderDiscountInfo,
} from '@shared/types';
import { DINE_IN_ORDER_TYPE, PICK_UP_ORDER_TYPE } from '../../shared/types';
import shared from '../styles/shared.module.css';
import styles from '../styles/OrdersList.module.css';
import { formatMoney as formatCurrency, displayInvoiceNumber } from '../lib/format';
import { useLiveChange } from '../live/useLiveChange';
import { PENDING_ORDER_PREFIX } from '@shared/orderQueueTypes';
import { SyncStatusIcon } from '../components/SyncStatusIcon';


const PAGE_SIZE = 25;
// How often the list refreshes itself, so the Kitchen pills stay current.
const AUTO_REFRESH_MS = 30_000;

// list_orders() no longer counts the outlet's whole history (that count was
// the linear cost that made it time out on large datasets) — it counts only
// up to this many rows past the current page. Keep in sync with the "+ 100"
// in db/functions.sql.
const COUNT_LOOKAHEAD = 100;

type StatusFilter = OrderListStatus | 'all';


function statusLabel(status: string): string {
  if (status === 'open') return 'Active';
  if (status === 'completed') return 'Completed';
  if (status === 'cancelled') return 'Cancelled';
  return status;
}

function statusClass(status: string): string {
  if (status === 'open') return styles.statusActive;
  if (status === 'completed') return styles.statusCompleted;
  if (status === 'cancelled') return styles.statusCancelled;
  return '';
}

/** `onNewOrder` shows the New order button (the caller passes it only when the user may place orders). */
export function OrdersList({ onNewOrder }: { onNewOrder?: () => void } = {}) {
  const { can, user } = useAuth();
  const confirm = useConfirm();
  const canPlaceOrder = can('orders.place');
  const canEditItems = can('orders.edit');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [page, setPage] = useState(1);

  const [rows, setRows] = useState<OrderListRow[]>([]);
  const [totalRows, setTotalRows] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useScreenTiming('Orders list', !loading, error !== null);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null,
  );
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);

  // Item view/edit modal — also carries the activity log, shown below the items table.
  // A dine-in row shows the WHOLE table's current batch (every order still on
  // that table), same grouping the Table Dashboard's "View Items" uses; a
  // takeaway/pickup row keeps showing just its own single order.
  const [detailOrderId, setDetailOrderId] = useState<string | null>(null);
  const [detailIsDineIn, setDetailIsDineIn] = useState(false);
  // Set only for a dine-in row whose invoice_number is known — the grid's
  // rows are already grouped by invoice (see list_orders() in
  // db/functions.sql), so opening one fetches the WHOLE invoice group via
  // a plain query rather than re-deriving the table's live batch
  // from a single anchor order id. Falls back to the older table-batch fetch
  // (getTableOrderDetail/getTableActivityLog) only for a legacy dine-in
  // order that predates the invoice_number column.
  const [detailInvoiceNumber, setDetailInvoiceNumber] = useState<string | null>(null);
  const [detailOrders, setDetailOrders] = useState<{ id: string; orderNumber: number; pendingRef?: string }[]>([]);
  const [detailNotice, setDetailNotice] = useState<string | undefined>(undefined);
  const [detailItems, setDetailItems] = useState<OrderDetailItem[]>([]);
  const [detailDiscounts, setDetailDiscounts] = useState<OrderDiscountInfo[]>([]);
  // Discount entered straight from the grid (no need to open the item view).
  const [discountRow, setDiscountRow] = useState<{ row: OrderListRow; orderIds: string[] } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Cancel-reason modal
  // What a pending cancel applies to: one order (any order type, or one round
  // of a dine-in table) or a whole dine-in invoice ("cancel all rounds").
  const [cancelTarget, setCancelTarget] = useState<
    | { scope: 'order'; orderId: string; title: string; summary: string }
    | { scope: 'invoice'; invoiceNumber: string; title: string; summary: string }
    | null
  >(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelApproval, setCancelApproval] = useState(false);
  // Server time minus this computer's time, from the last list read.
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const inFlight = useRef(false);
  const reloadAgain = useRef(false);
  const seq = useRef(0);
  const lastFullAt = useRef(0);
  const [refreshFailed, setRefreshFailed] = useState(false);

  const totalPages = Math.max(1, Math.ceil(totalRows / PAGE_SIZE));
  // True when the lookahead was exhausted — more rows exist than totalRows says.
  const totalIsApproximate = totalRows >= page * PAGE_SIZE + COUNT_LOOKAHEAD;

  // Tracks the previously-applied search term so the status auto-switch
  // below only fires on a genuine transition (search starting or clearing),
  // never on initial mount — a plain useEffect on [searchInput] would
  // otherwise also fire once on mount with an empty value and incorrectly
  // stomp on whatever status tab the page opened with.
  const prevSearchRef = useRef('');

  function applySearch(trimmed: string) {
    const wasSearching = prevSearchRef.current !== '';
    const isSearching = trimmed !== '';

    setDebouncedSearch(trimmed);
    if (isSearching && !wasSearching) {
      setStatusFilter('all'); // searching should look across every status, not just Active
    } else if (!isSearching && wasSearching) {
      setStatusFilter('active'); // back to the default view once search is cleared
    }

    prevSearchRef.current = trimmed;
    setPage(1);
  }

  // `silent` refreshes in place (no "Loading..." flash, no hidden table), for the
  // 10-second auto refresh and the Refresh button.
  async function load(silent = false) {
    // A background refresh never overlaps another request; a filter or page
    // change always goes through, and only the newest request's answer is used.
    if (silent && inFlight.current) return;
    const mine = ++seq.current;
    inFlight.current = true;
    try {
      if (silent) setRefreshing(true);
      else {
        setLoading(true);
        setError(null);
      }
      const result = await window.api.listOrders({
        status: statusFilter === 'all' ? null : statusFilter,
        search: debouncedSearch || undefined,
        from: fromDate || undefined,
        to: toDate || undefined,
        page,
        pageSize: PAGE_SIZE,
      });
      if (mine !== seq.current) return; // a newer request has been made since
      setRows(result.rows);
      lastFullAt.current = Date.now();
      const serverNow = result.rows.find((r) => r.kitchen?.now)?.kitchen?.now;
      if (serverNow) setClockOffsetMs(new Date(serverNow).getTime() - Date.now());
      setTotalRows(result.totalRows);
      setUpdatedAt(new Date());
      setRefreshFailed(false);
      setError(null);
    } catch (err) {
      if (mine !== seq.current) return;
      // A failed background refresh keeps the rows on screen and only says so.
      if (silent) setRefreshFailed(true);
      else setError(err instanceof Error ? err.message : 'Failed to load orders');
    } finally {
      if (mine === seq.current) {
        setLoading(false);
        setRefreshing(false);
        inFlight.current = false;
        if (reloadAgain.current) {
          reloadAgain.current = false;
          setTimeout(() => void loadRef.current(true), 0);
        }
      }
    }
  }

  // Debounce free-typed search input before it triggers a fetch — avoids
  // firing a request on every keystroke.
  useEffect(() => {
    const timer = setTimeout(() => applySearch(searchInput.trim()), 400);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, debouncedSearch, fromDate, toDate, page]);

  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    const timer = setInterval(() => {
      //if (!document.hidden) void tickRef.current();
    }, AUTO_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  // A change while a read is running reloads once more when it ends.
  useLiveChange(['orders'], () => {
    if (inFlight.current) reloadAgain.current = true;
    else void loadRef.current(true);
  });

  function selectStatus(s: StatusFilter) {
    setStatusFilter(s);
    setPage(1);
  }

  function flash(type: 'success' | 'error', text: string) {
    setMessage({ type, text });
    setTimeout(() => setMessage(null), 4000);
  }

  async function handlePrint(row: OrderListRow) {
    try {
      setBusyOrderId(row.orderId);
      await window.api.reprintOrder(row.invoiceNumber!);
      flash('success', 'Sent to printer');
    } catch (err) {
      flash('error', err instanceof Error ? err.message : 'Print failed');
    } finally {
      setBusyOrderId(null);
    }
  }

  // Completion is by invoice number: every open round on the invoice is completed
  // together, for dine-in and takeaway alike. Only an old order created before
  // invoice numbers existed falls back to its own id.
  async function handleComplete(r: OrderListRow) {
    const what = r.orderCount > 1 ? `all ${r.orderCount} orders on invoice ${r.invoiceNumber}` : r.invoiceNumber ? `invoice ${r.invoiceNumber}` : 'this order';
    if (
      !(await confirm({
        title: 'Complete order',
        message: `Mark ${what} as completed?`,
        confirmLabel: 'Complete',
      }))
    )
      return;
    const orderId = r.orderId;
    try {
      setBusyOrderId(orderId);
      // A queued order's bill number is temporary: it is completed by its (queued) order.
      if (r.invoiceNumber && !r.pendingSync) await window.api.completeInvoice(r.invoiceNumber, user?.id!);
      else await window.api.completeOrder(orderId, user?.id!);
      flash('success', r.orderCount > 1 ? 'Invoice completed' : 'Order completed');
      await load();
    } catch (err) {
      flash('error', err instanceof Error ? err.message : 'Failed to complete order');
    } finally {
      setBusyOrderId(null);
    }
  }

  async function completeOrder(orderId: string, title: string, summary: string = '') {
    //setCompleteTarget({ scope: 'order', orderId, title, summary });
    //if (!confirm(title + '\n' + summary)) return;
    if (
      !(await confirm({
        title: title,
        message: summary,
        confirmLabel: 'Complete',
      }))
    )
      return;
     try {
      setBusyOrderId(orderId);
      await window.api.completeOrder(orderId, user?.id!);
      flash('success', 'Order completed');
      // If the detail view is open (cancel-this-round), refresh it too.
      if (detailInvoiceNumber) await reloadDetail();
      await load();
    } catch (err) {
      flash('error', err instanceof Error ? err.message : 'Failed to complete order');
    } finally {
      setBusyOrderId(null);
    }
  }

  function openCancelOrder(orderId: string, title: string, summary = '') {
    setCancelTarget({ scope: 'order', orderId, title, summary });
    setCancelReason('');
  }

  function openCancelRow(r: OrderListRow) {
    if (r.orderCount > 1 && r.invoiceNumber) {
      setCancelTarget({
        scope: 'invoice',
        invoiceNumber: r.invoiceNumber,
        title: `Cancel all ${r.orderCount} orders`,
        summary: `${r.orderType === DINE_IN_ORDER_TYPE ? `Table ${r.tableNumber ?? '—'}` : 'Invoice'} · ${r.invoiceNumber} · ${formatCurrency(r.totalAmount)}. Every order (round) on this invoice will be cancelled and the table released.`,
      });
    } else {
      openCancelOrder(r.orderId, `Cancel Order ${r.orderNumber}`);
    }
    setCancelReason('');
  }

  // Step 1 of cancel: validate the reason, then ask for editor approval.
  function submitCancel() {
    if (!cancelTarget) return;
    if (!cancelReason.trim()) {
      flash('error', 'A reason is required to cancel an order');
      return;
    }
    setCancelApproval(true);
  }

  // Step 2: runs inside ApprovalModal; throws on a rejected approval so the
  // editor can retry without losing the reason.
  async function confirmCancel(approval: EditorApproval): Promise<void> {
    if (!cancelTarget) return;
    const reason = cancelReason.trim();
    if (cancelTarget.scope === 'invoice') {
      await window.api.cancelInvoiceWithReason(cancelTarget.invoiceNumber, reason, approval);
      flash('success', 'All orders on the invoice cancelled');
    } else {
      await window.api.cancelOrderWithReason(cancelTarget.orderId, reason, approval);
      flash('success', 'Order cancelled');
    }
    setCancelApproval(false);
    setCancelTarget(null);
    try {
      // If the detail view is open (cancel-this-round), refresh it too.
      if (detailInvoiceNumber) await reloadDetail();
      await load();
    } catch (err) {
      flash('error', err instanceof Error ? err.message : 'Cancelled, but failed to refresh');
    }
  }

  // Order detail is always fetched by invoice number — one path for every
  // order type. A dine-in invoice returns every round; a pickup/delivery
  // invoice returns its single order.
  async function fetchDetail(invoiceNumber: string) {
    const detail = await window.api.getInvoiceOrderDetail(invoiceNumber);
    setDetailOrders(detail.orders);
    setDetailItems(detail.items);
    setDetailDiscounts(detail.discounts ?? []);
    setDetailNotice(detail.notice);
  }

  async function openDetail(row: OrderListRow) {
    if (!row.invoiceNumber) {
      flash('error', 'This order has no invoice number, so its details cannot be loaded.');
      return;
    }
    setDetailOrderId(row.orderId);
    setDetailIsDineIn(row.orderType === DINE_IN_ORDER_TYPE);
    setDetailInvoiceNumber(row.invoiceNumber);
    try {
      setDetailLoading(true);
      await fetchDetail(row.invoiceNumber);
    } catch (err) {
      flash('error', err instanceof Error ? err.message : 'Failed to load order details');
      closeDetail();
    } finally {
      setDetailLoading(false);
    }
  }

  async function reloadDetail() {
    if (!detailInvoiceNumber) return;
    await fetchDetail(detailInvoiceNumber);
  }

  function closeDetail() {
    setDetailOrderId(null);
    setDetailIsDineIn(false);
    setDetailInvoiceNumber(null);
    setDetailOrders([]);
    setDetailItems([]);
    setDetailDiscounts([]);
    setDetailNotice(undefined);
  }

  // The write itself may throw (wrong approval PIN etc.) — that error
  // propagates to ApprovalModal. Refreshes after a successful write are
  // swallowed so a refresh hiccup is never shown as an approval failure.
  async function refreshAfterWrite(): Promise<void> {
    try {
      await Promise.all([reloadDetail(), load()]);
    } catch (err) {
      flash('error', err instanceof Error ? err.message : 'Saved, but failed to refresh');
    }
  }

  async function handleEditItem(
    orderItemId: string,
    quantity: number,
    reason: string,
    approval: EditorApproval,
  ): Promise<void> {
    await window.api.editOrderItem({ orderItemId, quantity, reason, approval });
    flash('success', 'Item updated');
    await refreshAfterWrite();
  }

  async function openDiscountRow(row: OrderListRow) {
    try {
      setBusyOrderId(row.orderId);
      // A dine-in invoice can hold several rounds; the discount covers every live one.
      const orderIds = row.invoiceNumber
        ? (await window.api.getInvoiceOrderDetail(row.invoiceNumber)).orders
            // Orders still in the queue (pending:...) are not in the database yet.
            .filter((o) => o.status !== 'cancelled' && !o.id.startsWith(PENDING_ORDER_PREFIX))
            .map((o) => o.id)
        : [row.orderId];
      if (orderIds.length === 0) throw new Error('This invoice has no live orders to discount.');
      setDiscountRow({ row, orderIds });
    } catch (err) {
      flash('error', err instanceof Error ? err.message : 'Could not open the discount dialog');
    } finally {
      setBusyOrderId(null);
    }
  }

  async function handleDiscount(
    orderIds: string[],
    mode: OrderDiscountMode,
    value: number | undefined,
    reason: string,
  ): Promise<void> {
    await window.api.setOrderDiscount({ orderIds, mode, value, reason });
    flash('success', mode === 'none' ? 'Discount removed' : mode === 'complimentary' ? 'Marked complimentary' : 'Discount applied');
    await refreshAfterWrite();
  }

  async function handleDeleteItem(
    item: OrderDetailItem,
    reason: string,
    approval: EditorApproval,
  ): Promise<void> {
    await window.api.deleteOrderItem(item.orderItemId, reason, approval);
    flash('success', 'Item removed');
    await refreshAfterWrite();
  }

  const detailOrder = useMemo(
    () => rows.find((r) => r.orderId === detailOrderId),
    [rows, detailOrderId],
  );

  return (
    <div className={shared.adminPage}>
      <div className={styles.titleRow}>
        <h2>Orders</h2>
        {(onNewOrder && canPlaceOrder) && (
          <button className={styles.newOrderBtn} onClick={onNewOrder}>
            <Icon name="plus" size={16} />
            New order
          </button>
        )}
      </div>

      <div className={styles.searchRow}>
        <input
          type="text"
          className={styles.searchInput}
          placeholder="Search by Order Number/Invoice Number..."
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
        />
        {searchInput && (
          <button
            className={styles.clearDatesBtn}
            onClick={() => {
              setSearchInput('');
              applySearch(''); // instant, no reason to wait for the debounce timer
            }}
          >
            Clear
          </button>
        )}
      </div>

      <div className={styles.filters}>
        <div className={styles.statusTabs}>
          {(['active', 'completed', 'cancelled', 'all'] as StatusFilter[]).map((s) => (
            <button
              key={s}
              className={`${styles.statusTab} ${statusFilter === s ? styles.statusTabActive : ''}`}
              onClick={() => selectStatus(s)}
            >
              {s === 'all' ? 'All' : statusLabel(s === 'active' ? 'open' : s)}
            </button>
          ))}
        </div>

        <div className={styles.dateRange}>
          <label>
            From
            <input
              type="date"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setPage(1);
              }}
            />
          </label>
          <label>
            To
            <input
              type="date"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setPage(1);
              }}
            />
          </label>
          {(fromDate || toDate) && (
            <button
              className={styles.clearDatesBtn}
              onClick={() => {
                setFromDate('');
                setToDate('');
                setPage(1);
              }}
            >
              Clear
            </button>
          )}
          <button
            className={styles.refreshBtn}
            onClick={() => void load(true)}
            disabled={loading || refreshing}
            title="Reload orders now (the list also updates by itself when an order changes)"
          >
            <Icon name="refresh" size={14} />
            {refreshing ? 'Updating…' : 'Refresh'}
          </button>
          {updatedAt && (
            <span className={styles.updatedAt} title="The list updates by itself when an order changes">
              {refreshFailed ? 'Could not refresh, showing the list from ' : 'Updated '}
              {updatedAt.toLocaleTimeString()}
            </span>
          )}
        </div>
      </div>

      <Toast message={message} />
      {error && <p className={styles.error}>{error}</p>}
      {loading && <p className={shared.pageMuted}>Loading orders…</p>}

      {!loading && !error && (
        <>
          <table className={shared.dataTable}>
            <thead>
              <tr>
                <th>Order / Table</th>
                <th>Invoice No.</th>
                <th>Type</th>
                <th>Placed from</th>
                <th>Created On</th>
                <th>Items</th>
                <th>Discount</th>
                <th>Total</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={10} className={shared.pageMuted}>
                    No orders match this filter.
                  </td>
                </tr>
              ) : (
                rows.map((r) => {
                  const grouped = r.orderCount > 1;
                  // A queued order (docs/ORDER_QUEUE.md): saved on this computer, not in the database yet. Read-only.
                  const pending = r.pendingSync;
                  if (pending) {
                    return (
                      <tr key={r.orderId} className={styles.pendingRow}>
                        <td className={styles.orderIdCell}>
                          {/* {r.orderType === DINE_IN_ORDER_TYPE ? `Table ${r.tableNumber ?? '—'}` : pending.ref} */}
                          <button className={styles.linkBtn} onClick={() => openDetail(r)}>
                          {r.orderType === DINE_IN_ORDER_TYPE
                            ? `Table ${r.tableNumber ?? '—'}`
                            : pending.ref}
                          </button>
                        </td>
                        <td>{displayInvoiceNumber(pending.invoiceRef!) ?? '—'}</td>
                        <td>{r.orderType}</td>
                        <td>
                          <span className={`${styles.sourceBadge} ${r.orderSource === 'mobile' ? styles.sourceMobile : styles.sourcePos}`}>
                            {r.orderSource === 'mobile' ? 'Mobile' : 'POS'}
                          </span>
                        </td>
                        <td>{new Date(r.createdAt).toLocaleString('en-IN', {day:'2-digit', month: '2-digit', year:'2-digit', hour:'2-digit', minute:'2-digit', hour12:true})}</td>
                        <td>{r.itemCount}</td>
                        <td>{r.discountAmount > 0 ? `− ${formatCurrency(r.discountAmount)}` : '—'}</td>
                        <td title="Estimate: the database works out the final total when the order is synced">≈ {formatCurrency(r.totalAmount)}</td>
                        <td>
                          <span
                            className={styles.pendingBadge}
                            title="Saved on this computer and not in the database yet. Print, edit, complete and cancel work once it is synced. See Order sync."
                          >
                            {r.status === 'completed' ? 'Completed · ' : ''}
                            {pending.state === 'failed' ? (
                              <span
                                className={styles.pendingBadge}
                                title="The database refused this order. See Order sync."
                              >
                                Not placed
                              </span>
                            ) : (
                              // Offline / not synced yet: an icon, the words in its tooltip (2026-12-10).
                              <SyncStatusIcon marks={r.pendingOrders ?? [pending]} />
                            )}
                          </span>
                        </td>
                        <td>
                          <div className={styles.actions}>
                            {pending.state !== 'failed' && (
                              <button
                                className={styles.iconBtn}
                                title="Print bill (printed on this computer; its bill number is temporary until it is synced)"
                                onClick={() => handlePrint(r)}
                                disabled={busyOrderId === r.orderId}
                              >
                                <Icon name="print" size={16} />
                              </button>
                            )}
                            {r.status === 'open' && pending.state !== 'failed' && can('orders.complete') && (
                              <button
                                className={styles.iconBtn}
                                title="Complete (sent after the order is synced)"
                                onClick={() => handleComplete(r)}
                                disabled={busyOrderId === r.orderId}
                              >
                                <Icon name="check" size={16} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  }
                  return (
                    <tr key={r.invoiceNumber ?? r.orderId}>
                      <td className={styles.orderIdCell}>
                      <button className={styles.linkBtn} onClick={() => openDetail(r)}>
                        {r.orderType === DINE_IN_ORDER_TYPE
                          ? `Table ${r.tableNumber ?? '—'}`
                          : r.orderNumber}
                      </button>
                        {grouped && (
                          <span className={styles.editedBadge} title="This invoice groups multiple orders/rounds">
                            {r.orderCount} <Icon name="orders" size={11} />
                          </span>
                        )}
                        {r.cancelledCount > 0 && r.cancelledCount < r.orderCount && (
                          <span
                            className={styles.partialCancelBadge}
                            title="Some orders on this invoice are cancelled; totals exclude them"
                          >
                            {r.cancelledCount} cancelled
                        </span>
                      )}
                    </td>
                    <td>{displayInvoiceNumber(r.invoiceNumber)}</td>
                    <td>{r.orderType === DINE_IN_ORDER_TYPE ? 'Dine In' : 'Takeaway'}</td>
                    <td>
                        <span
                          className={`${styles.sourceBadge} ${
                            r.orderSource === 'mobile' ? styles.sourceMobile : r.orderSource === 'mixed' ? styles.sourceMixed : styles.sourcePos
                          }`}
                          title={r.orderSource === 'mixed' ? 'Rounds on this invoice were placed from both the POS and a phone' : undefined}
                        >
                          {r.orderSource === 'mobile' ? 'Mobile' : r.orderSource === 'mixed' ? 'POS + Mobile' : 'POS'}
                        </span>
                      </td>
                      <td>{new Date(r.createdAt).toLocaleString('en-IN', {day:'2-digit', month: '2-digit', year:'2-digit', hour:'2-digit', minute:'2-digit', hour12:true})}</td>
                      <td>{r.itemCount}</td>
                      <td>{r.discountAmount > 0 ? `− ${formatCurrency(r.discountAmount)}` : '—'}</td>
                      <td>{formatCurrency(r.totalAmount)}</td>
                      <td>
                        <span className={`${styles.statusBadge} ${statusClass(r.status)}`}>
                          {statusLabel(r.status)}
                        </span>
                      </td>
                      <td>
                        <div className={styles.actions}>
                          <button
                            className={styles.iconBtn}
                            title="Print / Reprint"
                            onClick={() => handlePrint(r)}
                            disabled={busyOrderId === r.orderId}
                          >
                            <Icon name="print" size={16} />
                          </button>
                          <button
                            className={styles.iconBtn}
                            title={canEditItems && r.status === 'open' ? 'View / Edit Items' : 'View Items'}
                            onClick={() => openDetail(r)}
                            disabled={busyOrderId === r.orderId}
                          >
                            <Icon name={canEditItems && r.status === 'open' ? 'edit' : 'view'} size={16} />
                          </button>
                          {r.status === 'open' && (
                            <>
                              {can('orders.complete') && (
                              <button
                                className={styles.iconBtn}
                                title={grouped ? `Complete all ${r.orderCount} orders on this invoice` : 'Complete'}
                                onClick={() => handleComplete(r)}
                                disabled={busyOrderId === r.orderId}
                              >
                                <Icon name="check" size={16} />
                              </button>
                              )}
                              {can('orders.discount') && (
                              <button
                                className={styles.iconBtn}
                                title={r.discountAmount > 0 ? 'Change discount' : 'Discount / Complimentary'}
                                onClick={() => void openDiscountRow(r)}
                                disabled={busyOrderId === r.orderId || r.orderType === PICK_UP_ORDER_TYPE}
                              >
                                <span className={styles.pctIcon}>%</span>
                              </button>
                              )}
                              {can('orders.cancel') && (
                              <button
                                className={styles.iconBtn}
                                title={grouped ? `Cancel all ${r.orderCount} orders` : 'Cancel'}
                                onClick={() => openCancelRow(r)}
                                disabled={busyOrderId === r.orderId}
                              >
                                <Icon name="cancel" size={16} />
                              </button>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>

          <div className={styles.pagination}>
            <button
              className={styles.pageBtn}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
            >
              Previous
            </button>
            <span className={styles.pageInfo}>
              Page {page} of {totalPages}{totalIsApproximate ? '+' : ''} ({totalRows}
              {totalIsApproximate ? '+' : ''} order{totalRows === 1 ? '' : 's'})
            </span>
            <button
              className={styles.pageBtn}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
            >
              Next
            </button>
          </div>
        </>
      )}

      {discountRow && (
        <DiscountModal
          title={
            discountRow.row.orderType === 'dine-in'
              ? `Table ${discountRow.row.tableNumber ?? '—'}`
              : `Invoice ${discountRow.row.invoiceNumber ?? discountRow.row.orderId.slice(0, 8)}`
          }
          orderIds={discountRow.orderIds}
          currentDiscount={discountRow.row.discountAmount}
          currentTotal={discountRow.row.totalAmount}
          currentDiscountPercent={discountRow.row.discountValue}
          onClose={() => setDiscountRow(null)}
          onApply={async (mode, value, reason) => {
            await window.api.setOrderDiscount({ orderIds: discountRow.orderIds, mode, value, reason });
            flash(
              'success',
              mode === 'none' ? 'Discount removed' : mode === 'complimentary' ? 'Marked complimentary' : 'Discount applied',
            );
            setDiscountRow(null);
            await load();
          }}
        />
      )}

      {/* View / Edit items modal */}
      {detailOrderId && (
        <OrderDetailModal
          title={
            detailIsDineIn
              ? `Table ${detailOrder?.tableNumber ?? '—'}`
              : `Order# ${detailOrder?.orderNumber}`
          }
          headerAmount={detailOrder?.totalAmount}
          orders={detailOrders}
          discounts={detailDiscounts}
          meta={
            detailOrder
              ? {
                  orderType: detailOrder.orderType,
                  status: detailOrder.status,
                  invoiceNumber: detailOrder.invoiceNumber,
                  date: detailOrder.createdAt
                }
              : undefined
          }
          totals={
            detailOrder
              ? {
                  subtotalAmount: detailOrder.subtotalAmount,
                  taxAmount: detailOrder.taxAmount,
                  containerChargeAmount: detailOrder.containerChargeAmount,
                  discountAmount: detailOrder.discountAmount,
                  discountValue: detailOrder.discountValue,
                  totalAmount: detailOrder.totalAmount,
                  orderType: detailOrder.orderType,
                }
              : undefined
          }
          items={detailItems}
          loadLog={() => window.api.getOrdersActivityLog(detailOrder?.orderId!)}
          loading={detailLoading}
          editable={canEditItems}
          onClose={closeDetail}
          onCompleteRound={
            detailIsDineIn
              ? (round) =>
                  completeOrder(
                    round.id,
                    `Complete order #${round.orderNumber}`,
                    'Only this order is Completed; the other orders on the table stay as they are.',
                  )
              : undefined
          }
          onCancelRound={
            detailIsDineIn
              ? (round) =>
                  openCancelOrder(
                    round.id,
                    `Cancel order #${round.orderNumber}`,
                    'Only this order is cancelled; the other orders on the table stay as they are.',
                  )
              : undefined
          }
          onDiscount={handleDiscount}
          onEditItem={handleEditItem}
          onDeleteItem={handleDeleteItem}
          onMessage={flash}
        />
      )}

      {/* Cancel-reason modal */}
      {cancelTarget && (
        <div className={styles.modalOverlay} onClick={() => setCancelTarget(null)}>
          <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
            <h3>{cancelTarget.title}</h3>
            {cancelTarget.summary && <p className={shared.pageMuted}>{cancelTarget.summary}</p>}
            <label className={styles.formLabel}>
              Reason (required)
              <textarea
                rows={3}
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="Why is this order being cancelled?"
              />
            </label>
            <div className={styles.modalActions}>
              <button className={styles.cancelBtn} onClick={() => setCancelTarget(null)}>
                Back
              </button>
              <button
                className={styles.dangerBtn}
                onClick={submitCancel}
              >
                {cancelTarget.scope === 'invoice' ? 'Cancel All Orders' : 'Cancel Order'}
              </button>
            </div>
          </div>
          {cancelApproval && (
            <div onClick={(e) => e.stopPropagation()}>
              <ApprovalModal
                action={cancelTarget.title}
                onCancel={() => setCancelApproval(false)}
                onSubmit={confirmCancel}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
