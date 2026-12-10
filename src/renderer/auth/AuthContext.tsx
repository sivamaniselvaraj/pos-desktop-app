import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { AuthResult, AuthUser, MyAccess } from '@shared/types';
import { setOrgFormat } from '../lib/format';
import { applyBrand } from '../settings/brandSettings';

interface AuthContextValue {
  user: AuthUser | null;
  loading: boolean;
  /** Permissions and sidebar menus from the database; null until loaded. */
  access: MyAccess | null;
  /** True when the signed-in user has the permission (UI only; the database enforces it). */
  can: (permission: string) => boolean;
  signIn: (email: string, password: string) => Promise<AuthResult>;
  signOut: () => Promise<void>;
  /** Why the app signed the user out by itself (shown on the sign-in screen), or null. */
  notice: string | null;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [access, setAccess] = useState<MyAccess | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Restore a persisted session on first load.
  useEffect(() => {
    window.api
      .getSession()
      .then(setUser)
      .finally(() => setLoading(false));
  }, []);

  // The main process changed the sign-in by itself (docs/OFFLINE_SIGN_IN.md): an offline sign-in
  // was confirmed online (same user, new sign-in info) or the user was signed out, with why.
  useEffect(
    () =>
      window.api.onAuthChanged((change) => {
        setUser(change.user);
        if (!change.user) setNotice(change.message);
      }),
    [],
  );

  // (Re)load permissions and menus whenever the signed-in user changes (not when only the
  // sign-in info of the same user changes).
  const userId = user?.id ?? null;
  const userRole = user?.role ?? 'staff';
  useEffect(() => {
    if (!userId) {
      setAccess(null);
      setOrgFormat(null);
      // Signed out (or still restoring the session): keep this computer's last colour, so the
      // sign-in screen and the next start do not flash the default green.
      return;
    }
    let cancelled = false;
    window.api
      .getMyAccess()
      .then((a) => {
        if (cancelled) return;
        const next = a ?? { role: userRole, org: null, permissions: [], menus: [] };
        setOrgFormat(next.org); // before the pages render, so money/dates use the organization's settings
        applyBrand(next.org?.brandColor); // the business's app colour
        setAccess(next);
      })
      .catch(() => {
        if (!cancelled) setAccess({ role: userRole, org: null, permissions: [], menus: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [userId, userRole]);

  const can = (permission: string): boolean => !!access?.permissions.includes(permission);

  const signIn = async (email: string, password: string): Promise<AuthResult> => {
    const result = await window.api.signIn(email, password);
    if (result.success && result.user) {
      setNotice(null);
      setUser(result.user);
    }
    return result;
  };

  const signOut = async (): Promise<void> => {
    await window.api.signOut();
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{ user, loading, access, can, signIn, signOut, notice }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}
