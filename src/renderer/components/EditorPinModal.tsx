import { useState } from 'react';
import type { ManagedUser } from '@shared/types';
import { useConfirm } from '../context/ConfirmContext';
import own from '../styles/EditorPinModal.module.css';
import shared from '../styles/shared.module.css';

interface Props {
  editor: ManagedUser;
  /** When the editor's PIN was set, or null when they have none. */
  setAt: string | null;
  onClose: () => void;
  onSaved: (text: string) => void;
}

/**
 * User management: set or clear an editor's approval PIN (docs/APPROVAL_PIN.md).
 * The PIN is typed twice, sent once to the database (kept there only as a
 * hash) and never shown again; a forgotten PIN is simply set anew.
 */
export function EditorPinModal({ editor, setAt, onClose, onSaved }: Props) {
  const confirm = useConfirm();
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = editor.fullName || editor.email;
  const digits = (v: string) => v.replace(/\D/g, '').slice(0, 6);

  async function save() {
    if (!/^[0-9]{4,6}$/.test(pin)) return setError('The PIN must be 4 to 6 digits.');
    if (pin !== again) return setError('The two PINs do not match.');
    setBusy(true);
    setError(null);
    try {
      await window.api.setEditorPin(editor.userId, pin);
      onSaved(`Approval PIN ${setAt ? 'changed' : 'set'} for ${name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the PIN');
      setBusy(false);
    }
  }

  async function clear() {
    const ok = await confirm({
      title: 'Clear approval PIN',
      message: `${name} will not be able to approve edits, removals or cancellations until a new PIN is set.`,
      confirmLabel: 'Clear PIN',
      tone: 'danger',
    });
    if (!ok) return;
    setBusy(true);
    try {
      await window.api.setEditorPin(editor.userId, null);
      onSaved(`Approval PIN cleared for ${name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not clear the PIN');
      setBusy(false);
    }
  }

  return (
    <div className={shared.formOverlay} onClick={busy ? undefined : onClose}>
      <form
        className={shared.formModal}
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        autoComplete="off"
      >
        <h3>Approval PIN for {name}</h3>
        <p className={own.pinIntro}>
          {setAt
            ? `A PIN was set on ${new Date(setAt).toLocaleDateString()}. Enter a new one to change it.`
            : 'This editor has no PIN yet and cannot approve until one is set.'}{' '}
          The editor types it to approve edits, removals and cancellations. It must differ from the other
          editors&apos; PINs of the same outlet.
        </p>
        <label className={shared.formField}>
          New PIN (4 to 6 digits)
          <input
            type="password"
            inputMode="numeric"
            value={pin}
            onChange={(e) => setPin(digits(e.target.value))}
            autoFocus
            autoComplete="new-password"
            disabled={busy}
          />
        </label>
        <label className={shared.formField}>
          Type it again
          <input
            type="password"
            inputMode="numeric"
            value={again}
            onChange={(e) => setAgain(digits(e.target.value))}
            autoComplete="new-password"
            disabled={busy}
          />
        </label>
        {error && <p className={shared.errorBox}>{error}</p>}
        <div className={shared.formActions}>
          {setAt && (
            <button type="button" className={shared.formCancel} onClick={() => void clear()} disabled={busy}>
              Clear PIN
            </button>
          )}
          <button type="button" className={shared.formCancel} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className={shared.formSave} disabled={busy}>
            {busy ? 'Saving…' : 'Save PIN'}
          </button>
        </div>
      </form>
    </div>
  );
}
