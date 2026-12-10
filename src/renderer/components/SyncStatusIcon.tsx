import type { PendingSyncMark } from '@shared/orderQueueTypes';
import { Icon } from './Icon';
import styles from '../styles/SyncStatusIcon.module.css';

/**
 * SyncStatusIcon (docs/ORDER_QUEUE.md "Queued orders on the screens", 2026-12-10)
 * ---------------------------------------------------------------------------
 * The Orders list's mark for orders still in this computer's queue, an icon in
 * place of the old "Not synced yet" / "Not synced · offline" text:
 *  - offline (crossed-out cloud, red): the computer is offline; sent when the
 *    connection is back;
 *  - not synced yet (cloud with an up arrow, amber): being sent.
 * The words are in the tooltip and the aria-label. With several orders the
 * worst state wins (offline over not synced yet) and the tooltip names each.
 * A failed order ("Not placed") is not drawn here: the caller keeps its text.
 * ---------------------------------------------------------------------------
 */

export type SyncState = 'offline' | 'syncing';

export function syncStateOf(marks: PendingSyncMark[]): SyncState {
  return marks.some((m) => m.waitingForConnection) ? 'offline' : 'syncing';
}

export function syncLabel(state: SyncState): string {
  return state === 'offline' ? 'Not synced · offline' : 'Not synced yet';
}

export function SyncStatusIcon({ marks, size = 16 }: { marks: PendingSyncMark[]; size?: number }) {
  if (marks.length === 0) return null;
  const state = syncStateOf(marks);
  const refs = marks.map((m) => m.ref).join(', ');
  const what = marks.length === 1 ? `Order ${refs}` : `${marks.length} orders (${refs})`;
  const label =
    state === 'offline'
      ? `${syncLabel(state)}: ${what} saved on this computer. Sent to the database when the internet connection is back.`
      : `${syncLabel(state)}: ${what} saved on this computer and being sent to the database.`;
  return (
    <span
      className={`${styles.syncIcon} ${state === 'offline' ? styles.offline : styles.syncing}`}
      role="img"
      aria-label={label}
      title={`${label} Print and Complete work now; edit and cancel once synced. See Order sync.`}
    >
      <Icon name={state === 'offline' ? 'cloudOff' : 'cloudUpload'} size={size} />
      {marks.length > 1 && <span className={styles.count}>{marks.length}</span>}
    </span>
  );
}
