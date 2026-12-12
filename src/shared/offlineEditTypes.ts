// Edit, remove, cancel and discounts made offline (docs/OFFLINE_EDITS.md).
// Shared by the main process; also re-exported from shared/types.ts.

/**
 * One editor of this outlet as the database lists them (list_editor_approvals): their PIN as a bcrypt hash
 * (never the PIN). Kept in the encrypted local database and refreshed with the offline copy, so the editor's
 * PIN can be checked on this computer while the database cannot be reached.
 */
export interface EditorApprovalRecord {
  userId: string;
  name: string;
  /** bcrypt hash of the editor's PIN. */
  pinHash: string;
  setAt: string | null;
}

/**
 * An approval given on this computer while offline: which editor, and the PIN hash the typed PIN matched. It is sent
 * to the database instead of a PIN (p_approved_by, p_approval_hash); the database refuses it if the editor's PIN was
 * changed or removed meanwhile.
 */
export interface OfflineApproval {
  editorId: string;
  editorName: string;
  pinHash: string;
}
