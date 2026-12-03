import { memo } from 'react';
import type { KotCard, KotCardItem, KotStatus } from '@shared/types';
import { backsOf, forwardOf, isDine, isLive, stepOfItem, type KdsFlow } from './kdsCards';
import styles from '../styles/KDSBoard.module.css';

export const DINE = '#1f6aa5';
export const TAKE = '#8e44ad';

export function textOn(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return '#ffffff';
  const n = parseInt(m[1], 16);
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.6 ? '#2c3e50' : '#ffffff';
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** "Mark all ready", "Start all", "Serve all" from the step's action label. */
function allLabel(next: KotStatus): string {
  const label = (next.actionLabel || next.name).trim();
  const lower = label.toLowerCase();
  if (lower === 'start' || lower === 'serve') return `${label} all`;
  return `Mark all ${(next.actionLabel ? label : next.name).toLowerCase()}`;
}

/** The dish picker for a back move, shown on one card. */
export interface BackPick {
  cardId: string;
  to: KotStatus;
  ticked: Set<string>;
}

/**
 * One KDS card (docs/KDS_BOARD.md, "Redrawing: only what changed"). Memoized:
 * every prop is a plain value, an object kept across reloads (`card` by
 * reuseBoard, `status` and `flow` while the workflow is unchanged) or a callback
 * that never changes (useStableCallback in KDSBoard.tsx). So a live update, the
 * clock tick or a tap re-renders only the cards whose data, waiting minute,
 * busy flag, menu or picker changed.
 */
export interface KotCardViewProps {
  card: KotCard;
  /** The column the card sits in. */
  status: KotStatus;
  flow: KdsFlow;
  /** Waiting minutes and the header colour for them. */
  mins: number;
  headBg: string;
  /** "All ready" for 1.5 s after a move made here: the step's name, or undefined. */
  flash: string | undefined;
  /** kot.move */
  canMove: boolean;
  /** A card move ("Mark all", back move) is in progress. */
  cardBusy: boolean;
  /** Ids of this card's dishes with a move in progress, joined with ','. */
  busyItems: string;
  /** The ⋯ menu is open on this card. */
  menuOpen: boolean;
  /** The back-move dish picker, when it is open on this card. */
  picking: BackPick | null;
  onMoveDish: (k: KotCard, it: KotCardItem) => void;
  onMarkAll: (k: KotCard, to: KotStatus) => void;
  onToggleMenu: (cardId: string) => void;
  onOpenBack: (k: KotCard, to: KotStatus) => void;
  onTogglePick: (itemId: string) => void;
  onClosePick: () => void;
  onConfirmBack: (k: KotCard) => void;
}

export const KotCardView = memo(function KotCardView({
  card: k,
  status,
  flow,
  mins,
  headBg: bg,
  flash,
  canMove,
  cardBusy,
  busyItems,
  menuOpen,
  picking,
  onMoveDish,
  onMarkAll,
  onToggleMenu,
  onOpenBack,
  onTogglePick,
  onClosePick,
  onConfirmBack,
}: KotCardViewProps) {
  const busy = busyItems ? new Set(busyItems.split(',')) : null;
  const fg = textOn(bg);
  const typeColor = isDine(k) ? DINE : TAKE;
  const next = forwardOf(flow, k.statusId);
  const live = k.items.filter(isLive);
  const atStep = live.filter((it) => stepOfItem(flow, it, k)?.id === k.statusId);
  const done = live.length - atStep.length;
  const backs = backsOf(flow, k.statusId);
  // A queued order (not in the database yet, docs/ORDER_QUEUE.md): moves are saved and sent after it.
  const pending = k.pendingSync;
  const cardCanMove = canMove && pending?.state !== 'failed';
  // const strip = [
  //   isDine(k) ? 'DINE-IN' : 'TAKEAWAY',
  //   k.floor ? k.floor.toUpperCase() : null,
  //   k.kotCount > 1 ? `KOT ${k.kotNo} OF ${k.kotCount}` : null,
  // ]
  //   .filter(Boolean)
  //   .join(' · ');

  function dishControl(it: KotCardItem) {
    if (it.isDeleted) return <span className={styles.pillOff}>Removed</span>;
    if (it.statusCode === 'cancelled') return <span className={styles.pillOff}>Cancelled</span>;
    const step = stepOfItem(flow, it, k);
    const nextStep = forwardOf(flow, step?.id ?? null);
    const ahead = !!step && step.sortOrder > status.sortOrder;
    if (!ahead && nextStep && pending?.state !== 'failed') {
      return (
        <span className={styles.go} style={{ color: nextStep.color }}>
          {nextStep.actionLabel || nextStep.name} ›
        </span>
      );
    }
    if (step) {
      return (
        <span className={styles.pill} style={{ background: step.color, color: textOn(step.color) }}>
          ✓ {step.name}
          {nextStep && canMove && pending?.state !== 'failed' ? ' ›' : ''}
        </span>
      );
    }
    return null;
  }

  return (
    <div className={styles.card} style={{ borderColor: typeColor }}>
      {/* <div className={styles.strip} style={{ background: typeColor }}>
        {strip}
      </div> */}
      <div className={styles.head} style={{ background: bg, color: fg }}>
        <div className={styles.headRow1}>
          <span className={styles.title}>
            {isDine(k) ? `Table ${k.tableNumber ?? '-'}` : k.customerName || 'Takeaway'}
          </span>
          <span className={styles.chip}>{status.name}</span>
        </div>
        <div className={styles.headRow2}>
          <span>{pending ? pending.ref : `Order #${k.orderNumber}`}</span>
          <span className={styles.grow} />
          <span>{clock(k.createdAt)}</span>
          <span>{mins} min</span>
        </div>
        {next && live.length > 0 && (
          <div className={styles.prog}>
            <span className={styles.segs}>
              {live.map((it) => (
                <i
                  key={it.id}
                  className={
                    stepOfItem(flow, it, k)?.id !== k.statusId ? styles.segDone : undefined
                  }
                  style={{
                    background: stepOfItem(flow, it, k)?.id !== k.statusId ? fg : undefined,
                  }}
                />
              ))}
            </span>
            {done} of {live.length} {next.name.toLowerCase()}
          </div>
        )}
      </div>

      {flash !== undefined && <div className={styles.flash}>All {flash.toLowerCase()}</div>}
      {pending && (
        <div
          className={styles.pendingSync}
          title="Saved on this computer, not in the database yet. Moves made here are sent after it (Order sync)."
        >
          {pending.waitingForConnection
            ? 'Not synced · offline'
            : pending.state === 'failed'
              ? 'Not placed · see Order sync'
              : 'Not synced yet'}
        </div>
      )}

      {picking ? (
        <div className={styles.picker}>
          <div className={styles.pickHead}>
            Back to {picking.to.name.toLowerCase()} · untick dishes that should stay
          </div>
          {k.items.map((it) => {
            const movable = isLive(it) && stepOfItem(flow, it, k)?.id === k.statusId;
            const on = picking.ticked.has(it.id);
            return (
              <label key={it.id} className={`${styles.pickRow} ${movable ? '' : styles.pickOff}`}>
                <input
                  type="checkbox"
                  disabled={!movable}
                  checked={movable && on}
                  onChange={() => onTogglePick(it.id)}
                />
                <span className={styles.qty}>{it.quantity}x</span>
                <span className={styles.pickName}>
                  {it.name}
                  <small>
                    {movable
                      ? `now ${status.name}`
                      : it.isDeleted
                        ? 'removed'
                        : `${stepOfItem(flow, it, k)?.name ?? it.statusCode}, not moved`}
                  </small>
                </span>
              </label>
            );
          })}
          <div className={styles.actions}>
            <button className={styles.back} onClick={onClosePick}>
              Close
            </button>
            <button
              className={styles.next}
              disabled={picking.ticked.size === 0}
              onClick={() => onConfirmBack(k)}
            >
              Move {picking.ticked.size} dish{picking.ticked.size === 1 ? '' : 'es'} back
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className={styles.items}>
            {k.items.map((it) => {
              const step = stepOfItem(flow, it, k);
              const ahead = isLive(it) && !!step && step.sortOrder > status.sortOrder;
              const tappable = cardCanMove && isLive(it) && !!forwardOf(flow, step?.id ?? null);
              const cls = [
                styles.item,
                it.isDeleted || it.statusCode === 'cancelled' ? styles.deleted : '',
                ahead ? styles.ahead : '',
                tappable ? styles.tap : '',
                busy?.has(it.id) ? styles.itemBusy : '',
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <div
                  key={it.id}
                  className={cls}
                  role={tappable ? 'button' : undefined}
                  tabIndex={tappable ? 0 : undefined}
                  onClick={tappable ? () => onMoveDish(k, it) : undefined}
                  onKeyDown={
                    tappable
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onMoveDish(k, it);
                          }
                        }
                      : undefined
                  }
                >
                  <span className={styles.qty}>{it.quantity}x</span>
                  <div className={styles.itemText}>
                    <div className={styles.name}>{it.name}</div>
                    {it.note && <div className={styles.note}>{it.note}</div>}
                  </div>
                  {dishControl(it)}
                </div>
              );
            })}
            {k.notes && (
              <div className={styles.kotNote}>
                <b>Note:</b> {k.notes}
              </div>
            )}
          </div>
          {cardCanMove && (next || backs.length > 0) && (
            <div className={styles.actions}>
              {backs.length > 0 && (
                <div className={styles.moreWrap}>
                  <button
                    className={styles.more}
                    aria-label="Send dishes back"
                    disabled={cardBusy}
                    onClick={() => onToggleMenu(k.id)}
                  >
                    ⋯
                  </button>
                  {menuOpen && (
                    <div className={styles.menu}>
                      {backs.map((b) => (
                        <button key={b.id} onClick={() => onOpenBack(k, b)}>
                          <i className={styles.sw} style={{ background: b.color }} />
                          Back to {b.name.toLowerCase()}…
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {next && atStep.length > 0 && (
                <button
                  className={styles.next}
                  disabled={cardBusy}
                  onClick={() => onMarkAll(k, next)}
                >
                  {allLabel(next)}
                  {atStep.length < live.length ? ` · ${atStep.length} left` : ''}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
});
