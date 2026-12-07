import { useCallback, useEffect, useRef, useState } from 'react';
import type { OrderQueueEvent } from '@shared/orderQueueTypes';
import { useOrderQueue, useOrderQueueEvents } from './useOrderQueue';
import { queueStateText } from './orderQueue';
import { shortTime } from '../offline/offline';
import styles from './styles/OrderQueueIndicator.module.css';
import { displayInvoiceNumber } from '../lib/format';

/**
 * Header pill for the order queue (docs/ORDER_QUEUE.md): hidden while no
 * order is waiting. "Sending 2" (blue) while orders are on their way, "1 not
 * placed" (red) when one failed. A click lists them with Try again and Print
 * KOT (nothing is ever removed: a failed order stays until it is placed), and
 * links to the Order sync page.
 * Also shows, for a few seconds, an order that went through in the background.
 */
export function OrderQueueIndicator({ onOpenPage }: { onOpenPage?: () => void }) {
  const status = useOrderQueue();
  const [open, setOpen] = useState(false);
  const [flash, setFlash] = useState<OrderQueueEvent | null>(null);
  const [kotError, setKotError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  const onEvent = useCallback((e: OrderQueueEvent) => setFlash(e), []);
  useOrderQueueEvents(onEvent);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), flash.outcome === 'placed' ? 6000 : 12000);
    return () => clearTimeout(t);
  }, [flash]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const jobs = status?.jobs ?? [];
  const failed = jobs.filter((j) => j.state === 'failed').length;
  const pending = jobs.length - failed;
  if (jobs.length === 0 && !flash) return null;

  async function printKot(id: string) {
    const r = await window.api.printQueuedKot(id).catch((e: unknown) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
    if (!r.ok) setKotError(r.message);
    else setKotError(null);
  }

  const pillClass = failed > 0 ? styles.failed : styles.sending;
  return (
    <div className={styles.wrap} ref={ref}>
      {jobs.length > 0 && (
        <button
          className={`${styles.pill} ${pillClass}`}
          onClick={() => setOpen((o) => !o)}
          aria-haspopup="dialog"
          aria-expanded={open}
          title="Orders saved on this computer that have not reached the database yet"
        >
          <span className={styles.mark} />
          {failed > 0 ? `${failed} not placed` : `Sending ${pending}`}
          {failed > 0 && pending > 0 ? ` · sending ${pending}` : ''}
        </button>
      )}
      {flash && !open && (
        <div className={`${styles.flash} ${flash.outcome === 'failed' ? styles.flashBad : ''}`} role="status">
          {flash.outcome === 'placed'
            ? `Order ${flash.orderNumber ?? ''}${flash.offlineOrderRef ? ` (was ${flash.offlineOrderRef})` : ''} placed (${flash.label})${flash.kotPrinted ? ', KOT already printed' : ''}`
            : `Order not placed (${flash.label}): ${flash.error ?? ''}`}
        </div>
      )}
      {open && (
        <div className={styles.panel} role="dialog" aria-label="Order queue">
          <div className={styles.head}>
            <strong>Orders being sent</strong>
            <span className={styles.hint}>Saved on this computer, sent one at a time. KOTs print at once with a temporary number.</span>
          </div>
          {kotError && <div className={styles.kotErr} role="alert">KOT not printed: {kotError}</div>}
          {jobs.length === 0 ? (
            <div className={styles.empty}>Every order has reached the database.</div>
          ) : (
            <ul className={styles.list}>
              {jobs.map((j) => (
                <li key={j.id} className={styles.item}>
                  <div className={styles.row}>
                    <span className={styles.label}>
                      <span className={styles.ref}>{j.ref}</span>
                      {j.kind === 'phone' ? 'Phone · ' : ''}
                      {j.label}
                    </span>
                    <span className={styles.time}>{shortTime(j.createdAt)}</span>
                  </div>
                  <div className={`${styles.state} ${j.state === 'failed' ? styles.stateBad : ''}`}>
                    {queueStateText(j)}
                  </div>
                  {j.offlineOrderRef && (
                    <div className={styles.error}>
                      Temporary numbers: order {j.offlineOrderRef}, invoice {displayInvoiceNumber(j.offlineInvoiceRef!) ?? '—'}
                    </div>
                  )}
                  {j.lastError && <div className={styles.error}>{j.lastError}</div>}
                  <div className={j.kotPrinted ? (j.state === 'failed' ? styles.kotNo : styles.kotOk) : styles.kotNo}>
                    {j.kotPrinted
                      ? j.state === 'failed'
                        ? `KOT already printed (${j.ref}): tell the kitchen`
                        : `KOT printed (${j.ref})`
                      : 'KOT not printed yet'}
                  </div>
                  {j.state !== 'sending' && (
                    <div className={styles.actions}>
                      {j.state !== 'waiting' && (
                        <button className={styles.link} onClick={() => void window.api.retryQueuedOrder(j.id)}>
                          {j.state === 'failed' ? 'Try again' : 'Send now'}
                        </button>
                      )}
                      {!j.kotPrinted && j.state !== 'failed' && (
                        <button className={styles.link} onClick={() => void printKot(j.id)}>
                          Print KOT
                        </button>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {onOpenPage && (
            <button
              className={styles.pageLink}
              onClick={() => {
                setOpen(false);
                onOpenPage();
              }}
            >
              Open Order sync
            </button>
          )}
        </div>
      )}
    </div>
  );
}
