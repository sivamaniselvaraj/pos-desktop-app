import { useEffect, useMemo, useState } from 'react';
import type { OrderQueueJobView, OrderSyncEntry } from '@shared/orderQueueTypes';
import { Icon } from '../components/Icon';
import { Toast } from '../components/Toast';
import { useOfflineStatus } from '../offline/useOfflineStatus';
import { useOrderQueue, useOrderSyncLog } from './useOrderQueue';
import { durationText, queueStateText } from './orderQueue';
import { shortTime } from '../offline/offline';
import { useScreenTiming } from '../lib/timing';
import styles from './styles/OrderSync.module.css';
import { displayInvoiceNumber } from '../lib/format';

type Filter = 'all' | 'offline' | 'failed';

function connectionText(state: string | undefined): { text: string; tone: 'ok' | 'bad' | 'wait' } {
  switch (state) {
    case 'online':
      return { text: 'Online', tone: 'ok' };
    case 'offline':
      return { text: 'Offline: orders wait on this computer', tone: 'bad' };
    case 'syncing':
      return { text: 'Back online, updating', tone: 'wait' };
    default:
      return { text: 'Checking the connection', tone: 'wait' };
  }
}

function numbers(e: { offlineOrderRef: string | null; offlineInvoiceRef: string | null }) {
  return e.offlineOrderRef ? `${e.offlineOrderRef} · ${displayInvoiceNumber(e.offlineInvoiceRef ?? '—')}` : '—';
}

/**
 * Order sync (docs/ORDER_QUEUE.md): every order request saved on this
 * computer on its way to the database. Shows the connection, what is still
 * waiting (with Try again and Print KOT; nothing can be removed), and the
 * orders that reached the database in the last 2 days with their temporary
 * and final numbers.
 */
export function OrderSyncPage() {
  const status = useOrderQueue();
  const log = useOrderSyncLog();
  const offline = useOfflineStatus();
  const [now, setNow] = useState(() => Date.now());
  const [filter, setFilter] = useState<Filter>('all');
  const [busy, setBusy] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  useScreenTiming('Order sync', status !== null && log !== null);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  const flash = (type: 'success' | 'error', text: string) => {
    setMessage({ type, text });
    setTimeout(() => setMessage(null), 4000);
  };

  const jobs = useMemo(() => status?.jobs ?? [], [status]);
  const waitingIds = useMemo(() => new Set(jobs.map((j) => j.id)), [jobs]);
  // A failed order still in the queue shows above, not twice.
  const history = (log?.entries ?? []).filter((e) => !waitingIds.has(e.id));
  const shown = history.filter((e) =>
    filter === 'offline' ? e.entryMode === 'offline' : filter === 'failed' ? e.outcome === 'failed' : true,
  );
  const failedCount = jobs.filter((j) => j.state === 'failed').length;
  const today = new Date().toDateString();
  const offlineToday = history.filter(
    (e) => e.outcome === 'placed' && e.entryMode === 'offline' && new Date(e.finishedAt).toDateString() === today,
  ).length;
  const conn = connectionText(offline?.state);

  async function syncNow() {
    setSyncing(true);
    try {
      const r = await window.api.syncOrdersNow();
      flash(r.online ? 'success' : 'error', r.message);
    } catch (err) {
      flash('error', `Sync failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncing(false);
    }
  }

  async function retry(j: OrderQueueJobView) {
    setBusy(j.id);
    try {
      await window.api.retryQueuedOrder(j.id);
    } finally {
      setBusy(null);
    }
  }

  async function printKot(j: OrderQueueJobView) {
    setBusy(j.id);
    try {
      const r = await window.api.printQueuedKot(j.id);
      flash(r.ok ? 'success' : 'error', r.ok ? `${j.ref}: ${r.message}` : `KOT not printed: ${r.message}`);
    } catch (err) {
      flash('error', `KOT not printed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <div>
          <h2>Order sync</h2>
          <p className={styles.sub}>
            Every order is saved on this computer first, then sent to the database one at a time, oldest
            first. Orders placed while offline get temporary numbers (off-…) and their final numbers when
            they reach the database.
          </p>
        </div>
        <button
          className={styles.primary}
          onClick={() => void syncNow()}
          disabled={syncing}
          title="Send every waiting or failed order now, then update this computer's copy of the menu, tables and orders"
        >
          <Icon name="refresh" size={15} />
          {syncing ? 'Syncing…' : failedCount > 0 ? 'Sync now (try again all)' : 'Sync now'}
        </button>
      </div>

      <Toast message={message} />

      <div className={styles.tiles}>
        <div className={`${styles.tile} ${styles[conn.tone]}`}>
          <span className={styles.tileLabel}>Connection</span>
          <span className={styles.tileValue}>
            <span className={styles.dot} />
            {conn.text}
          </span>
          <span className={styles.tileNote}>
            {offline?.state === 'online'
              ? `Since ${shortTime(offline.since)}`
              : `Last reached ${shortTime(offline?.lastOnlineAt)}`}
          </span>
        </div>
        <div className={styles.tile}>
          <span className={styles.tileLabel}>Waiting to send</span>
          <span className={styles.tileValue}>{jobs.length - failedCount}</span>
          <span className={styles.tileNote}>
            {jobs.length > 0 ? `Oldest waiting ${durationText(jobs[0].createdAt, now)}` : 'Nothing waiting'}
          </span>
        </div>
        <div className={`${styles.tile} ${failedCount > 0 ? styles.bad : ''}`}>
          <span className={styles.tileLabel}>Not placed</span>
          <span className={styles.tileValue}>{failedCount}</span>
          <span className={styles.tileNote}>{failedCount > 0 ? 'Check and try again below' : 'None'}</span>
        </div>
        <div className={styles.tile}>
          <span className={styles.tileLabel}>Last order synced</span>
          <span className={styles.tileValue}>{shortTime(log?.lastPlacedAt)}</span>
          <span className={styles.tileNote}>{offlineToday} placed offline today</span>
        </div>
      </div>

      <h3 className={styles.sectionTitle}>Still on this computer</h3>
      {jobs.length === 0 ? (
        <div className={styles.empty}>Every order has reached the database.</div>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Ref</th>
                <th>Order</th>
                <th>Status</th>
                <th>Temporary numbers</th>
                <th>Tries</th>
                <th>Waiting</th>
                <th>KOT</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {jobs.map((j) => (
                <tr key={j.id} className={j.state === 'failed' ? styles.rowBad : ''}>
                  <td>
                    <span className={styles.ref}>{j.ref}</span>
                  </td>
                  <td>
                    <div>{j.label}</div>
                    <div className={styles.muted}>
                      {j.kind === 'phone' ? 'Phone' : 'POS'} · saved {shortTime(j.createdAt)}
                    </div>
                  </td>
                  <td>
                    <div className={j.state === 'failed' ? styles.textBad : ''}>{queueStateText(j)}</div>
                    {j.lastError && <div className={styles.errorText}>{j.lastError}</div>}
                  </td>
                  <td>{numbers(j)}</td>
                  <td>{j.attempts}</td>
                  <td>{durationText(j.createdAt, now)}</td>
                  <td>
                    {j.kotPrinted ? (
                      <span className={j.state === 'failed' ? styles.textBad : styles.textOk}>
                        {j.state === 'failed' ? 'Printed: tell the kitchen' : 'Printed'}
                      </span>
                    ) : (
                      <span className={styles.muted}>Not yet</span>
                    )}
                  </td>
                  <td className={styles.actions}>
                    {j.state !== 'sending' && j.state !== 'waiting' && (
                      <button className={styles.ghost} disabled={busy === j.id} onClick={() => void retry(j)}>
                        <Icon name="refresh" size={14} />
                        {j.state === 'failed' ? 'Try again' : 'Send now'}
                      </button>
                    )}
                    {!j.kotPrinted && j.state !== 'failed' && (
                      <button className={styles.ghost} disabled={busy === j.id} onClick={() => void printKot(j)}>
                        <Icon name="print" size={14} />
                        Print KOT
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className={styles.sectionHead}>
        <h3 className={styles.sectionTitle}>Synced in the last 2 days</h3>
        <div className={styles.filters} role="group" aria-label="Show">
          {(
            [
              ['all', 'All'],
              ['offline', 'Placed offline'],
              ['failed', 'Not placed'],
            ] as const
          ).map(([f, label]) => (
            <button
              key={f}
              className={`${styles.filter} ${filter === f ? styles.filterOn : ''}`}
              onClick={() => setFilter(f)}
              aria-pressed={filter === f}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {shown.length === 0 ? (
        <div className={styles.empty}>
          {filter === 'all' ? 'No orders sent from this computer in the last 2 days.' : 'None in the last 2 days.'}
        </div>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Synced</th>
                <th>Order</th>
                <th>Mode</th>
                <th>Temporary numbers</th>
                <th>Final numbers</th>
                <th>Tries</th>
                <th>Took</th>
                <th>KOT</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((e: OrderSyncEntry) => (
                <tr key={e.id} className={e.outcome === 'failed' ? styles.rowBad : ''}>
                  <td>{shortTime(e.finishedAt)}</td>
                  <td>
                    <div>{e.label}</div>
                    <div className={styles.muted}>{e.kind === 'phone' ? 'Phone' : 'POS'}</div>
                  </td>
                  <td>
                    <span className={e.entryMode === 'offline' ? styles.chipOffline : styles.chipOnline}>
                      {e.entryMode === 'offline' ? 'Offline' : 'Online'}
                    </span>
                  </td>
                  <td>{numbers(e)}</td>
                  <td>
                    {e.outcome === 'placed' ? (
                      <>
                        <strong>#{e.orderNumber ?? '—'}</strong>
                        <span className={styles.muted}> · {displayInvoiceNumber(e.invoiceNumber ?? '—')}</span>
                      </>
                    ) : (
                      <>
                        <div className={styles.textBad}>Not placed</div>
                        {e.error && <div className={styles.errorText}>{e.error}</div>}
                      </>
                    )}
                  </td>
                  <td>{e.attempts}</td>
                  <td>{durationText(e.createdAt, Date.parse(e.finishedAt))}</td>
                  <td>{e.kotPrinted ? 'Printed offline' : <span className={styles.muted}>Normal</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
