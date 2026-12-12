import { useEffect, useState } from 'react';
import type { OfflineStatus } from '@shared/offlineTypes';
import { Icon } from '../components/Icon';
import { shortTime } from '../offline/offline';
import { useAuth } from './AuthContext';
import styles from './styles/SignInBanner.module.css';

/**
 * Offline sign-in banner (docs/OFFLINE_SIGN_IN.md), under the header.
 *  - (The blue "Signed in without internet" banner was removed 2026-12-09.)
 *  - Without internet for 2 days since the sign-in was last checked: when it
 *    ends (3 days), so staff connect the computer in time. Stays until online.
 */
export function SignInBanner({ status }: { status: OfflineStatus | null }) {
  const { user } = useAuth();
  const info = user?.signInInfo;
  const [now, setNow] = useState(() => Date.now());

  // The warning starts by the clock, not by an event: look again every minute.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  if (!info) return null;
  const offline = status?.state === 'offline';
  const warn = offline && now >= new Date(info.warnFrom).getTime();

  if (warn) {
    return (
      <div className={`${styles.banner} ${styles.danger}`} role="alert">
        <span className={styles.icon}>
          <Icon name="alert" size={16} />
        </span>
        <span className={styles.text}>
          <strong>Connect this computer to the internet.</strong> Your sign-in was last checked {shortTime(info.verifiedAt)};
          without internet it ends at {shortTime(info.expiresAt)} and you will need the internet to sign in again.
        </span>
      </div>
    );
  }

  return null;
}
