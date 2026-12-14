/**
 * auth/offlineLoginCore.ts
 * ---------------------------------------------------------------------------
 * Offline sign-in rules (docs/OFFLINE_SIGN_IN.md, OFFLINE_MODE.md phase 4).
 * No Electron and no database here, so the rules are tested on their own
 * (tests/offline/offlineLogin.test.ts).
 *
 *  - After every online sign-in, the password is kept as a salted scrypt hash
 *    (never the password) in this computer's encrypted local database, with
 *    the user's profile and the time the database last confirmed the user.
 *  - Offline, a user with such a record signs in with the same email and
 *    password, for up to OFFLINE_LOGIN_DAYS after that confirmation
 *    (decision 3: 3 days, warning from day 2).
 *  - 5 wrong passwords in a row lock offline sign-in for that account for
 *    15 minutes (kept across restarts).
 * ---------------------------------------------------------------------------
 */
import { randomBytes, scrypt, timingSafeEqual } from 'crypto';
import type { UserProfile } from '../data/ports';

export const OFFLINE_LOGIN_DAYS = 3;
export const OFFLINE_LOGIN_WARN_DAYS = 2;
export const MAX_WRONG_PASSWORDS = 5;
export const LOCK_MINUTES = 15;
const DAY_MS = 86_400_000;

/** scrypt cost (OWASP: N = 2^17, r = 8, p = 1, about 128 MiB and a few hundred ms). */
export interface HashParams {
  n: number;
  r: number;
  p: number;
}
export const DEFAULT_HASH_PARAMS: HashParams = { n: 2 ** 17, r: 8, p: 1 };
const KEY_LEN = 32;

export interface OfflineLoginRecord {
  /** Lower-case email as typed at the online sign-in; the key of the record. */
  email: string;
  userId: string;
  outletId: string;
  /** scrypt$<n>$<r>$<p>$<salt b64>$<hash b64> */
  passwordHash: string;
  profile: UserProfile;
  outletName?: string;
  /** Last time the database confirmed this user (sign-in, or online while signed in). */
  verifiedAt: string;
  wrongCount: number;
  lockedUntil: string | null;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function scryptAsync(password: string, salt: Buffer, params: HashParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFKC'),
      salt,
      KEY_LEN,
      { N: params.n, r: params.r, p: params.p, maxmem: 256 * params.n * params.r + 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

/** A new salted hash of the password. */
export async function hashPassword(password: string, params: HashParams = DEFAULT_HASH_PARAMS): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, params);
  return ['scrypt', params.n, params.r, params.p, salt.toString('base64'), key.toString('base64')].join('$');
}

/** True when the password matches the stored hash (constant-time compare). */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [n, r, p] = parts.slice(1, 4).map(Number);
  if (![n, r, p].every((v) => Number.isInteger(v) && v > 0)) return false;
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  try {
    const key = await scryptAsync(password, salt, { n, r, p });
    return key.length === expected.length && timingSafeEqual(key, expected);
  } catch {
    return false;
  }
}

/** When an offline sign-in made from this confirmation stops working, and when the warning starts. */
export function offlineWindow(verifiedAt: string, now: Date): { expiresAt: string; warnFrom: string; expired: boolean; warn: boolean } {
  const parsed = new Date(verifiedAt).getTime();
  const valid = Number.isFinite(parsed);
  const v = valid ? parsed : 0; // a broken date counts as long ago: expired
  const expires = v + OFFLINE_LOGIN_DAYS * DAY_MS;
  const warnFrom = v + OFFLINE_LOGIN_WARN_DAYS * DAY_MS;
  const t = now.getTime();
  return {
    expiresAt: new Date(expires).toISOString(),
    warnFrom: new Date(warnFrom).toISOString(),
    expired: !valid || t >= expires,
    warn: t >= warnFrom,
  };
}

export const OFFLINE_MESSAGES = {
  unknown:
    'No internet connection, and this account has not signed in on this computer in the last 3 days. Signing in needs the internet; try again when the connection is back.',
  expired:
    'No internet connection. This account last signed in online on this computer more than 3 days ago, so it needs the internet to sign in.',
  otherOutlet: 'No internet connection. This account belongs to another outlet setup, so it needs the internet to sign in.',
  disabled: 'This account has been disabled. Contact an administrator.',
  wrong: 'Wrong email or password.',
  locked: `Too many wrong passwords. Offline sign-in for this account is locked for ${LOCK_MINUTES} minutes.`,
} as const;

export type OfflineCheck =
  | { ok: true; record: OfflineLoginRecord }
  | { ok: false; reason: keyof typeof OFFLINE_MESSAGES; error: string; record: OfflineLoginRecord | null };

/**
 * Checks an offline sign-in against the saved record. Returns the record to
 * save back (wrong-password count and lock updated) in every case that has one.
 */
export async function checkOfflineSignIn(
  record: OfflineLoginRecord | null,
  password: string,
  outletId: string,
  now: Date,
): Promise<OfflineCheck> {
  const fail = (reason: keyof typeof OFFLINE_MESSAGES, rec: OfflineLoginRecord | null): OfflineCheck => ({
    ok: false,
    reason,
    error: OFFLINE_MESSAGES[reason],
    record: rec,
  });
  if (!record) return fail('unknown', null);
  if (record.lockedUntil && new Date(record.lockedUntil).getTime() > now.getTime()) return fail('locked', null);
  if (!outletId || record.outletId !== outletId) return fail('otherOutlet', null);
  if (offlineWindow(record.verifiedAt, now).expired) return fail('expired', null);

  const good = await verifyPassword(password, record.passwordHash);
  if (!good) {
    const wrongCount = (record.lockedUntil ? 0 : record.wrongCount) + 1;
    const locked = wrongCount >= MAX_WRONG_PASSWORDS;
    const next: OfflineLoginRecord = {
      ...record,
      wrongCount: locked ? 0 : wrongCount,
      lockedUntil: locked ? new Date(now.getTime() + LOCK_MINUTES * 60_000).toISOString() : null,
    };
    return fail(locked ? 'locked' : 'wrong', next);
  }
  if (!record.profile.isActive) return fail('disabled', null);
  return { ok: true, record: { ...record, wrongCount: 0, lockedUntil: null } };
}

/**
 * While confirming an offline sign-in online: looks retryable (network,
 * time-out, busy server) rather than a refusal of the password, which signs
 * the user out.
 */
export function looksTemporary(error: string): boolean {
  return /fetch|network|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|timed? ?out|did not answer|No internet|too many|rate limit|\b50[0234]\b|Gateway|Unavailable/i.test(
    error,
  );
}
