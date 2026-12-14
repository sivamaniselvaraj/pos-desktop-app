/**
 * auth/offlineLogin.ts
 * ---------------------------------------------------------------------------
 * Keeps the offline sign-in records (docs/OFFLINE_SIGN_IN.md) in this
 * computer's encrypted local database. The rules are in offlineLoginCore.ts;
 * this file only reads and writes them. Never throws: offline sign-in is a
 * safety net and must not break an online sign-in.
 * ---------------------------------------------------------------------------
 */
import { config } from '../config';
import { offline, type UserProfile } from '../data';
import {
  checkOfflineSignIn,
  hashPassword,
  normalizeEmail,
  type OfflineCheck,
  type OfflineLoginRecord,
} from './offlineLoginCore';

function log(msg: string): void {
  console.log(`[offline sign-in] ${msg}`);
}

/** The outlet this computer works for ('' when not known yet). */
export function localOutletId(): string {
  return config.outletId || offline.getStore()?.outletId || '';
}

/**
 * After an online sign-in: keeps a hash of the password for signing in
 * offline later. Only for users of this computer's outlet (decision 8).
 */
export async function rememberLogin(
  email: string,
  password: string,
  userId: string,
  profile: UserProfile,
  outletName: string | undefined,
): Promise<void> {
  const store = offline.getStore();
  if (!store || !profile.outletId || !password) return;
  const outlet = localOutletId();
  if (outlet && outlet !== profile.outletId) return;
  try {
    const record: OfflineLoginRecord = {
      email: normalizeEmail(email),
      userId,
      outletId: profile.outletId,
      passwordHash: await hashPassword(password),
      profile,
      outletName,
      verifiedAt: new Date().toISOString(),
      wrongCount: 0,
      lockedUntil: null,
    };
    store.putOfflineLogin(record.email, userId, record.outletId, record);
  } catch (err) {
    log(`could not save the offline sign-in: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Checks an offline sign-in and saves the wrong-password count. */
export async function checkLocalSignIn(email: string, password: string): Promise<OfflineCheck> {
  const store = offline.getStore();
  const key = normalizeEmail(email);
  let record: OfflineLoginRecord | null = null;
  try {
    record = (store?.getOfflineLogin(key) as OfflineLoginRecord | null) ?? null;
  } catch (err) {
    log(`could not read the offline sign-in: ${err instanceof Error ? err.message : String(err)}`);
  }
  const result = await checkOfflineSignIn(record, password, localOutletId(), new Date());
  if (result.record && store) {
    try {
      store.putOfflineLogin(key, result.record.userId, result.record.outletId, result.record);
    } catch (err) {
      log(`could not save the offline sign-in: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!result.ok) log(`refused for ${key}: ${result.reason}`);
  return result;
}

/** The database confirmed this user just now (or the app is online with their session). */
export function touchVerified(userId: string, at: Date, profile?: UserProfile): void {
  const store = offline.getStore();
  if (!store) return;
  try {
    for (const raw of store.listOfflineLoginsForUser(userId)) {
      const rec = raw as OfflineLoginRecord;
      store.putOfflineLogin(rec.email, rec.userId, rec.outletId, { ...rec, verifiedAt: at.toISOString(), profile: profile ?? rec.profile });
    }
  } catch (err) {
    log(`could not update the offline sign-in: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Password changed or account disabled: this account can no longer sign in offline here. */
export function forgetLogins(userId: string): void {
  try {
    const n = offline.getStore()?.deleteOfflineLoginsForUser(userId) ?? 0;
    if (n) log(`removed ${n} offline sign-in record(s) of ${userId}`);
  } catch (err) {
    log(`could not remove the offline sign-in: ${err instanceof Error ? err.message : String(err)}`);
  }
}
