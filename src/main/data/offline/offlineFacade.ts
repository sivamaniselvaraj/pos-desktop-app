/**
 * data/offline/offlineFacade.ts
 * ---------------------------------------------------------------------------
 * Wraps the cloud provider's repositories so the managers keep calling
 * `db.*` exactly as before, and:
 *
 *  - Reference reads (MIRRORED below) are saved in the local database each
 *    time they succeed (only when the answer changed, by hash). When the
 *    database cannot be reached they are answered from that copy.
 *  - Every other call (writes, orders, reports) still goes to the database.
 *    When it fails because the connection is down it fails fast with one
 *    clear message instead of a raw network error.
 *
 * Online, reads go to the database first (with a time limit), so a change
 * made on another computer shows at once; the local copy is the fallback.
 * Offline (two failed health checks), mirrored reads do not wait for the
 * network at all.
 *
 * Copies are kept per outlet (the local file is bound to one outlet) and, for
 * answers that depend on who is signed in, per user: a user never gets
 * another user's permissions from the copy.
 * ---------------------------------------------------------------------------
 */
import type { ConnectivityMonitor } from './connectivity';
import { withTimeout } from './connectivity';
import type { LocalStore } from './localStore';

/** shared: the same for everyone in the outlet. user: depends on the signed-in user (permissions). */
export interface MirrorRule {
  scope: 'shared' | 'user';
  /** The provider returns null/undefined instead of throwing when it fails (e.g. loadProfile). */
  emptyIsFailure?: boolean;
}

/** Tier A reads (docs/OFFLINE_MODE.md section 3) kept in the local database. */
export const MIRRORED: Record<string, Record<string, MirrorRule>> = {
  auth: {
    loadProfile: { scope: 'shared', emptyIsFailure: true }, // keyed by the user id argument
    loadOutletName: { scope: 'shared', emptyIsFailure: true },
  },
  access: {
    fetchMyAccess: { scope: 'user', emptyIsFailure: true },
    getReceiptText: { scope: 'shared' },
  },
  orders: {
    fetchOutletById: { scope: 'shared' },
    // Offline bills (2026-12-03, docs/OFFLINE_BILLS.md): the orders and items of each open bill,
    // kept after every Dashboard / Takeaway read whose totals changed, so Print Bill works offline.
    fetchBillOrders: { scope: 'shared' },
    // Unprinted KOTs offline (2026-12-07, docs/ORDER_QUEUE.md): the last list, shown while offline.
    listUnprintedKots: { scope: 'user' },
  },
  orderEntry: {
    getTaxRates: { scope: 'user' },
  },
  tax: {
    list: { scope: 'user' },
  },
  kots: {
    getWorkflow: { scope: 'user' },
    // The KDS board offline (2026-12-01): the last board, plus the queued orders (docs/ORDER_QUEUE.md).
    getBoard: { scope: 'user' },
  },
  remoteOrders: {
    getKotSettings: { scope: 'user' },
  },
  tables: {
    listTableNumbers: { scope: 'shared' },
    // Order cache (2026-11-30, docs/ORDER_QUEUE.md): the Dashboard's table tiles and the Tables
    // page, answered from the last copy while offline. Per user: they need orders permissions.
    listCards: { scope: 'user' },
    listManaged: { scope: 'user' },
  },
  // Order cache: the Orders list, the Takeaway tab (listOrders + listOrderCustomers) and the order
  // detail modal. Read-only offline; copies older than ORDER_CACHE_DAYS are pruned.
  orderAdmin: {
    listKotSetup: { scope: 'user' },
    getDiscountSettings: { scope: 'user' },
    getDiscountOptions: { scope: 'user' },
    listOrders: { scope: 'user' },
    listOrderCustomers: { scope: 'user' },
    listInvoiceOrders: { scope: 'user' },
    listItemsForOrders: { scope: 'user' },
    getOrderDiscounts: { scope: 'user' },
    // Offline edits (2026-12-11, docs/OFFLINE_EDITS.md): the outlet's editors with their PIN hashes, to check
    // an approval PIN on this computer. Per user (the database lists them only for users who may edit or cancel).
    listEditorApprovals: { scope: 'user' },
  },
  menu: {
    fetchMenu: { scope: 'shared' },
    listCategories: { scope: 'user' },
  },
};

/** Order data in the copy (repo.method of the order cache): pruned after ORDER_CACHE_DAYS. */
export const ORDER_CACHE_METHODS = [
  'tables.listCards',
  'tables.listManaged',
  'orderAdmin.listOrders',
  'orderAdmin.listOrderCustomers',
  'orderAdmin.listInvoiceOrders',
  'orderAdmin.listItemsForOrders',
  'orderAdmin.getOrderDiscounts',
  'orders.fetchBillOrders',
  'orders.listUnprintedKots',
];
/** Order copies not confirmed for this long are deleted (docs/OFFLINE_MODE.md decision 7: about 2 days). */
export const ORDER_CACHE_DAYS = 2;

/** Never wrapped: the health check itself. */
const PASS_THROUGH = new Set(['orders.isReachable']);

/** How long an online read may take before the local copy is tried. */
export const READ_TIMEOUT_MS = 8_000;

export const OFFLINE_MESSAGE = 'No internet connection. This needs the database; try again when the connection is back.';
export const NOT_SAVED_MESSAGE =
  'No internet connection, and this has not been saved on this computer yet. Try again when the connection is back.';

/** What the wrapped auth.signIn answers when the database cannot be reached; auth/authManager.ts then signs in offline. */
export const SIGN_IN_OFFLINE_MESSAGE = 'No internet connection: the database cannot be reached.';

/** While a user signed in offline is not yet confirmed by the database (docs/OFFLINE_SIGN_IN.md). */
export const SIGNED_IN_OFFLINE_MESSAGE =
  'Signed in without internet: this needs the database and works once your sign-in is checked online, a few seconds after the connection is back.';

export class OfflineError extends Error {
  readonly offline = true;
}

export interface OfflineFacadeDeps {
  monitor: ConnectivityMonitor;
  /** The local database, or null when it is not available (not started, native module missing). */
  getStore: () => LocalStore | null;
  /** This computer's outlet ('' when not known yet). */
  getOutletId: () => string;
  readTimeoutMs?: number;
  log?: (msg: string) => void;
}

export function snapshotKey(repo: string, method: string, scope: string, args: unknown[]): string {
  return `${repo}.${method}|${scope}|${JSON.stringify(args)}`;
}

type AnyFn = (...args: unknown[]) => unknown;

export class OfflineFacade {
  private currentUserId: string | null = null;
  /**
   * True while the signed-in user signed in offline and the database has not
   * confirmed them yet (no database session). Everything but auth then works
   * as if offline, so a read made without a session never overwrites the copy.
   */
  private unconfirmed = false;
  private wrapped = new WeakMap<object, object>();
  private readonly log: (msg: string) => void;
  /** Told of every mirrored read the database answered (not the copy), with when the read started. */
  private freshRead: ((repo: string, method: string, key: string, startedAt: string) => void) | null = null;

  constructor(private readonly deps: OfflineFacadeDeps) {
    this.log = deps.log ?? ((m) => console.log(`[offline] ${m}`));
  }

  setCurrentUser(userId: string | null): void {
    this.currentUserId = userId;
  }

  get currentUser(): string | null {
    return this.currentUserId;
  }

  setSessionUnconfirmed(value: boolean): void {
    this.unconfirmed = value;
  }

  /** The signed-in user has no database session yet (signed in offline). */
  get sessionUnconfirmed(): boolean {
    return this.unconfirmed;
  }

  /** Offline, or signed in offline and not confirmed yet: only the copy may answer. */
  private copyOnly(repo: string): boolean {
    return this.deps.monitor.isOffline() || (this.unconfirmed && repo !== 'auth');
  }

  /** The repository with every method wrapped (cached per repository object). */
  wrap<T extends object>(repoName: string, repo: T): T {
    const cached = this.wrapped.get(repo);
    if (cached) return cached as T;
    const out: Record<string, unknown> = {};
    for (const [method, value] of Object.entries(repo)) {
      if (typeof value !== 'function') {
        out[method] = value;
        continue;
      }
      const fn = (value as AnyFn).bind(repo);
      const id = `${repoName}.${method}`;
      if (PASS_THROUGH.has(id)) out[method] = fn;
      else if (MIRRORED[repoName]?.[method]) out[method] = this.mirrored(repoName, method, MIRRORED[repoName][method], fn);
      else out[method] = this.guarded(repoName, fn);
    }
    if (repoName === 'auth') this.trackUser(out);
    this.wrapped.set(repo, out);
    return out as T;
  }

  /** Remembers who is signed in, for user-scoped copies. */
  private trackUser(auth: Record<string, unknown>): void {
    const signIn = auth.signIn as AnyFn;
    const signOut = auth.signOut as AnyFn;
    const getSessionUser = auth.getSessionUser as AnyFn;
    auth.signIn = async (...args: unknown[]) => {
      const res = (await signIn(...args)) as { ok: boolean; user?: { id: string }; error?: string };
      if (res?.ok && res.user) this.currentUserId = res.user.id;
      else if (res && !res.ok && !(await this.deps.monitor.checkNow(true))) {
        // The provider reports a network failure as a sign-in error; say what it is.
        return { ok: false, error: SIGN_IN_OFFLINE_MESSAGE };
      }
      return res;
    };
    auth.signOut = async (...args: unknown[]) => {
      this.currentUserId = null;
      return signOut(...args);
    };
    auth.getSessionUser = async (...args: unknown[]) => {
      const user = (await getSessionUser(...args)) as { id: string } | null;
      this.currentUserId = user?.id ?? null;
      return user;
    };
  }

  /** Not mirrored: always the database; a failure while the connection is down gets the clear message. */
  private guarded(repo: string, fn: AnyFn): AnyFn {
    return async (...args: unknown[]) => {
      if (this.unconfirmed && repo !== 'auth') throw new OfflineError(SIGNED_IN_OFFLINE_MESSAGE);
      try {
        return await fn(...args);
      } catch (err) {
        if (err instanceof OfflineError) throw err;
        const reachable = await this.deps.monitor.checkNow(true);
        if (!reachable) throw new OfflineError(OFFLINE_MESSAGE);
        throw err;
      }
    };
  }

  /**
   * Called after each mirrored read the database itself answered, with the
   * copy's key and the time the read started (2026-12-12, orders placed just
   * before the connection dropped: docs/ORDER_QUEUE.md "Orders placed just
   * before going offline"). Never called for an answer from the copy.
   */
  onFreshRead(listener: ((repo: string, method: string, key: string, startedAt: string) => void) | null): void {
    this.freshRead = listener;
  }

  /** The key of a mirrored read's copy for the signed-in user, or null (not mirrored, nobody signed in). */
  copyKey(repo: string, method: string, args: unknown[]): string | null {
    const rule = MIRRORED[repo]?.[method];
    if (!rule) return null;
    const scope = rule.scope === 'shared' ? 'shared' : this.currentUserId ? `user:${this.currentUserId}` : null;
    return scope ? snapshotKey(repo, method, scope, args) : null;
  }

  /**
   * The saved copy of a mirrored read, without asking the database (null when
   * none). Used to tell whether a copy is still up to date before reading it again.
   */
  peekCopy<T>(repo: string, method: string, args: unknown[]): T | null {
    const rule = MIRRORED[repo]?.[method];
    const store = this.deps.getStore();
    const outlet = this.deps.getOutletId();
    if (!rule || !store || !outlet) return null;
    const scope = rule.scope === 'shared' ? 'shared' : this.currentUserId ? `user:${this.currentUserId}` : null;
    if (!scope) return null;
    try {
      return (store.getSnapshot(outlet, snapshotKey(repo, method, scope, args))?.payload as T) ?? null;
    } catch {
      return null;
    }
  }

  private mirrored(repo: string, method: string, rule: MirrorRule, fn: AnyFn): AnyFn {
    return async (...args: unknown[]) => {
      const store = this.deps.getStore();
      const outlet = this.deps.getOutletId();
      const scope = rule.scope === 'shared' ? 'shared' : this.currentUserId ? `user:${this.currentUserId}` : null;
      const usable = store !== null && Boolean(outlet) && scope !== null;
      const key = scope ? snapshotKey(repo, method, scope, args) : '';

      const fromCopy = (): unknown => {
        const snap = usable ? store!.getSnapshot(outlet, key) : null;
        if (!snap) throw new OfflineError(NOT_SAVED_MESSAGE);
        return snap.payload;
      };

      if (usable && this.copyOnly(repo)) return fromCopy();
      if (this.unconfirmed && repo !== 'auth') throw new OfflineError(NOT_SAVED_MESSAGE);

      let result: unknown;
      const startedAt = new Date().toISOString();
      try {
        result = await withTimeout(
          Promise.resolve(fn(...args)),
          this.deps.readTimeoutMs ?? READ_TIMEOUT_MS,
          'The database did not answer in time.',
        );
      } catch (err) {
        if (await this.deps.monitor.checkNow(true)) throw err; // the database is there: a real error
        if (!usable) throw new OfflineError(OFFLINE_MESSAGE);
        this.log(`${repo}.${method}: database unreachable, answered from this computer's copy`);
        return fromCopy();
      }

      if (rule.emptyIsFailure && result == null) {
        // The provider hides its errors as "nothing": only the health check can tell.
        // Offline with no copy: throw rather than answer "nothing", so a caller
        // never takes the empty answer as real (e.g. signs the user out for "no profile").
        if (!(await this.deps.monitor.checkNow(true))) return fromCopy();
        return result;
      }

      if (key && this.freshRead) {
        try {
          this.freshRead(repo, method, key, startedAt);
        } catch (err) {
          this.log(`fresh-read listener failed for ${repo}.${method}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (usable) {
        try {
          store!.putSnapshot(outlet, key, { repo, method, scope: scope! }, result);
        } catch (err) {
          // The copy is a safety net: failing to save it must never fail the read.
          this.log(`could not save ${repo}.${method} locally: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return result;
    };
  }
}
