import { useState } from 'react';
import type { EditorApproval } from '@shared/types';
import { useOfflineStatus } from '../offline/useOfflineStatus';
import shared from '../styles/shared.module.css';
import styles from '../styles/ApprovalModal.module.css';

export interface ApprovalModalProps {
  /** What is being approved, e.g. `Remove "Paneer Tikka"`. */
  action: string;
  /** Persist the change with the entered credentials. Throw to show the message inline and let the editor retry. */
  onSubmit: (approval: EditorApproval) => Promise<void>;
  onCancel: () => void;
}

const MAX = 6;

/**
 * Editor approval for EVERY edit / remove / cancel (docs/APPROVAL_PIN.md):
 * the editor types their approval PIN (4 to 6 digits, set by an admin in
 * User management). The database checks it
 * inside the same call as the change and records which editor approved; this
 * component only collects it and is never trusted to decide anything. The
 * PIN lives in component state only and is discarded when the modal closes.
 */
export function ApprovalModal({ action, onSubmit, onCancel }: ApprovalModalProps) {
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Offline (docs/OFFLINE_EDITS.md) the PIN is checked on this computer and the change is sent when the connection is back.
  const offlineNow = useOfflineStatus()?.state === 'offline';

  const type = (value: string) => setPin(value.replace(/\D/g, '').slice(0, MAX));

  async function submit() {
    if (busy) return;
    if (pin.length < 4) {
      setError('Enter the editor’s approval PIN (4 to 6 digits)');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSubmit({ pin });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval failed');
      setPin('');
      setBusy(false);
    }
    // On success the parent unmounts this modal.
  }

  return (
    <div className={styles.overlay} onClick={busy ? undefined : onCancel}>
      <form
        className={styles.modal}
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        autoComplete="off"
      >
        <h3>Editor approval</h3>
        <p className={styles.muted}>{action}. An editor enters their approval PIN.</p>

        <label className={styles.label}>
          Approval PIN
          <input
            className={styles.pinInput}
            type="password"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={MAX}
            value={pin}
            onChange={(e) => {
              setError(null);
              type(e.target.value);
            }}
            autoFocus
            autoComplete="off"
            aria-describedby="approval-pin-hint"
            disabled={busy}
          />
        </label>
        <p id="approval-pin-hint" className={shared.fieldHint}>
          No PIN yet? An admin sets it in User management.
        </p>
        {offlineNow && (
          <p className={styles.hint}>
            No internet: the PIN is checked on this computer and the change is sent to the database when the connection is back.
          </p>
        )}

        {error && <p className={styles.error}>{error}</p>}

        <div className={styles.actions}>
          <button type="button" className={styles.cancelBtn} onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className={styles.approveBtn} disabled={busy || pin.length < 4}>
            {busy ? 'Checking…' : 'Approve'}
          </button>
        </div>
      </form>
    </div>
  );
}
