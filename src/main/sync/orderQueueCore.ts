/**
 * orderQueueCore.ts
 * ---------------------------------------------------------------------------
 * The order queue's rules (docs/ORDER_QUEUE.md), with no Electron or database
 * import so they can be tested on their own (npm run test:queue).
 *
 *  - Saved first: a request is written to the store before it is sent.
 *  - One at a time, oldest first: requests are sent in the order they came.
 *  - Idempotent: each request has an id (the request id). Sending it again,
 *    after a timeout, a lost reply or a restart, returns the same order,
 *    because the database keeps the id with the order. Submitting the same id
 *    again while it is queued joins the queued request instead of adding one.
 *  - Retries: a network problem, a timeout or a signed-out desktop is retried
 *    with a growing wait (5 s, 10 s, 20 s, 40 s, then every 60 s), for up to
 *    MAX_AGE_MS (2 hours). A refusal from the database (item off, table
 *    inactive, not allowed) is final.
 *  - Connection first: while the computer is offline (deps.isOnline) nothing
 *    is sent and no try is counted; the request waits for the connection and
 *    the queue looks again every OFFLINE_RECHECK_MS (60 s). When the
 *    connection comes back (kick) or on Sync now it is sent at once.
 *  - An order whose KOT already printed here never stops trying by itself:
 *    the kitchen is cooking it, so it must reach the database.
 *  - A final failure nobody is waiting for (the screen gave up waiting, or the
 *    app restarted) stays in the list as "failed" until someone retries or
 *    dismisses it, so no order disappears without anyone seeing it.
 * ---------------------------------------------------------------------------
 */
import type { OrderQueueJobView, OrderQueueStatus } from '../../shared/orderQueueTypes';

/** 'action': a KOT move or Complete made offline, sent after the orders before it (orderActionsCore.ts). */
export type QueueJobKind = 'pos' | 'phone' | 'action';
export type QueueJobState = 'waiting' | 'sending' | 'retrying' | 'failed';

export interface QueueJob<P = unknown> {
  /** The request id: also sent to the database, which keeps it with the order. */
  id: string;
  kind: QueueJobKind;
  /** What the screen shows, e.g. "Table 4 · 3 items". */
  label: string;
  payload: P;
  outletId: string;
  createdAt: string;
  attempts: number;
  state: QueueJobState;
  lastError: string | null;
  nextAttemptAt: string | null;
  /** Set by Try again: the 2-hour limit counts from here instead of createdAt. */
  retriedAt?: string;
  /**
   * The KOT was printed on this computer while the order waited (claimLocalKot). Sent with the
   * order so the database saves its lines as printed and the KOT never prints a second time.
   */
  kotPrinted?: boolean;
  /** Temporary numbers given while it waited offline ("off-118", "off-2026-11-30-00043"); the final ones come when it is placed. */
  offlineOrderRef?: string;
  offlineInvoiceRef?: string;
  /** Not sent because the computer is offline: it goes as soon as the connection is back. */
  waitingForConnection?: boolean;
}

/** Temporary numbers for a queued order (offlineNumbers.ts). */
export interface OfflineRefs {
  orderRef: string;
  invoiceRef: string;
}

/** The short reference printed on a KOT made while the order waited ("Q-7F3C"), until it has an order number. */
export function queueRef(id: string): string {
  const tail = id.replace(/[^A-Za-z0-9]/g, '').slice(-4).toUpperCase();
  return `Q-${tail || '0000'}`;
}

export interface QueueStore<P> {
  load(): QueueJob<P>[];
  save(jobs: QueueJob<P>[]): void;
}

export type ErrorKind = 'retry' | 'fail';

export interface QueueDeps<P, R> {
  store: QueueStore<P>;
  /** Sends one request. Must be safe to call again with the same job (idempotent by job.id). */
  run(job: QueueJob<P>): Promise<R>;
  /** 'retry' for a network problem or timeout, 'fail' for a refusal. */
  classify(err: unknown): ErrorKind;
  now?: () => number;
  /** Called after every change (for the UI). */
  onChange?: (status: OrderQueueStatus) => void;
  /** A request went through. `waited` is false when no caller was waiting for it any more. */
  onDone?: (job: QueueJob<P>, result: R, waited: boolean) => void;
  /** A request failed for good. */
  onFailed?: (job: QueueJob<P>, message: string, waited: boolean) => void;
  attemptTimeoutMs?: number;
  maxAgeMs?: number;
  /** Wait before the next try (default backoffMs). */
  backoff?: (attempts: number) => number;
  /** False while the computer is offline: nothing is sent and no try is counted. Default: always online. */
  isOnline?: () => boolean;
  /** How often a request waiting for the connection looks again (default OFFLINE_RECHECK_MS). */
  offlineRecheckMs?: number;
  /** True for a request that must never stop trying by itself (a bill printed or a payment taken offline). */
  keepTrying?: (job: QueueJob<P>) => boolean;
  log?: (msg: string) => void;
  /** Timers, replaceable in tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export const ATTEMPT_TIMEOUT_MS = 30_000;
/** After this a request stops retrying by itself and waits for Try again or Remove (an order hours late would surprise the kitchen). */
export const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const RECENT_KEEP = 50;
const RECENT_MS = 10 * 60 * 1000;

/** While offline the queue looks at the connection again this often (a reconnect sends at once anyway). */
export const OFFLINE_RECHECK_MS = 60_000;
export const WAITING_FOR_CONNECTION = 'Waiting for the connection.';

/** 5 s, 10 s, 20 s, 40 s, then every 60 s. */
export function backoffMs(attempts: number): number {
  return Math.min(60_000, 5000 * 2 ** Math.max(0, attempts - 1));
}

export const TIMEOUT_MESSAGE = 'The database did not answer in time.';

/**
 * Network problems, time-outs and a signed-out desktop are worth retrying;
 * anything the database itself refused is not. When unsure, retry: the
 * request id makes a second send safe.
 */
export function classifyOrderError(err: unknown): ErrorKind {
  if (err && typeof err === 'object' && (err as { offline?: boolean }).offline === true) return 'retry';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (
    /fetch failed|failed to fetch|network|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|timed? ?out|did not answer|No internet|Bad Gateway|Service Unavailable|Gateway Time|\b50[234]\b|JWT|Not authenticated|not signed in|session/i.test(
      msg,
    )
  ) {
    return 'retry';
  }
  return 'fail';
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(TIMEOUT_MESSAGE)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export interface QueueInput<P> {
  id: string;
  kind: QueueJobKind;
  label: string;
  payload: P;
  outletId: string;
}

interface Waiter<R> {
  resolve: (r: R) => void;
  reject: (e: Error) => void;
}

export class OrderQueue<P, R> {
  private jobs: QueueJob<P>[];
  private readonly waiters = new Map<string, Waiter<R>[]>();
  private readonly fingerprints = new Map<string, string>();
  private readonly recent = new Map<string, { at: number; result: R }>();
  private busy = false;
  private timer: unknown = null;
  private paused = false;
  private readonly now: () => number;

  constructor(private readonly deps: QueueDeps<P, R>) {
    this.now = deps.now ?? Date.now;
    let loaded: QueueJob<P>[] = [];
    try {
      loaded = deps.store.load();
    } catch (err) {
      deps.log?.(`[orderQueue] could not read the saved queue: ${err instanceof Error ? err.message : err}`);
    }
    // A send cut short by a restart is sent again: the request id makes that safe.
    this.jobs = loaded.map((j) =>
      j.state === 'sending' ? { ...j, state: 'retrying', nextAttemptAt: new Date(this.now()).toISOString() } : j,
    );
    for (const j of this.jobs) this.fingerprints.set(j.id, fingerprint(j.payload));
  }

  /** Starts sending (call once the app is ready). */
  start(): void {
    this.paused = false;
    this.schedule(0);
  }

  stop(): void {
    this.paused = true;
    if (this.timer != null) (this.deps.clearTimer ?? clearTimeout)(this.timer as ReturnType<typeof setTimeout>);
    this.timer = null;
  }

  /**
   * Saves the request, then sends it in turn. The promise settles when it is
   * placed or refused. The same id again: joins the queued request (the same
   * order), or answers from the last result when it already went through.
   */
  submit(input: QueueInput<P>): Promise<R> {
    return this.enqueue(input).promise;
  }

  /**
   * Waits up to `ms` for a submitted request. `done: false` means it is still
   * in the queue and will keep going on its own; the caller may stop waiting.
   */
  async submitAndWait(
    input: QueueInput<P>,
    ms: number,
  ): Promise<{ done: true; result: R } | { done: false; job: OrderQueueJobView }> {
    const { promise, waiter } = this.enqueue(input);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), ms);
    });
    try {
      const r = await Promise.race([promise, late]);
      if (r !== 'late') return { done: true, result: r };
      const job = this.jobs.find((j) => j.id === input.id);
      if (!job) return { done: true, result: await promise }; // finished in the same tick
      // The caller stops waiting; the request keeps going and its outcome is pushed to the screen.
      if (waiter) this.removeWaiter(input.id, waiter);
      promise.catch(() => undefined);
      return { done: false, job: view(job, this.now()) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private enqueue(input: QueueInput<P>): { promise: Promise<R>; waiter: Waiter<R> | null } {
    const fp = fingerprint(input.payload);
    const done = this.recent.get(input.id);
    if (done) {
      const known = this.fingerprints.get(input.id);
      if (known !== undefined && known !== fp) {
        return { promise: Promise.reject(new Error('This request id was already used for a different order.')), waiter: null };
      }
      return { promise: Promise.resolve(done.result), waiter: null };
    }
    const existing = this.jobs.find((j) => j.id === input.id);
    if (existing) {
      if (this.fingerprints.get(input.id) !== fp) {
        return {
          promise: Promise.reject(
            new Error('This order is already being sent with different items. Wait for it, or dismiss it first.'),
          ),
          waiter: null,
        };
      }
      if (existing.state === 'failed') {
        // Asking again is a retry.
        existing.retriedAt = new Date(this.now()).toISOString();
        existing.state = 'waiting';
        existing.lastError = null;
        existing.nextAttemptAt = null;
        this.persist();
      }
    } else {
      const job: QueueJob<P> = {
        id: input.id,
        kind: input.kind,
        label: input.label,
        payload: input.payload,
        outletId: input.outletId,
        createdAt: new Date(this.now()).toISOString(),
        attempts: 0,
        state: 'waiting',
        lastError: null,
        nextAttemptAt: null,
      };
      this.jobs.push(job);
      this.fingerprints.set(job.id, fp);
      this.persist(); // saved before it is sent
    }
    let waiter: Waiter<R> | null = null;
    const promise = new Promise<R>((resolve, reject) => {
      waiter = { resolve, reject };
      const list = this.waiters.get(input.id) ?? [];
      list.push(waiter);
      this.waiters.set(input.id, list);
    });
    this.schedule(0);
    return { promise, waiter };
  }

  /** Sends a waiting or failed request now. */
  retry(id: string): boolean {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || job.state === 'sending') return false;
    if (job.state === 'failed') job.retriedAt = new Date(this.now()).toISOString();
    job.state = job.state === 'failed' ? 'waiting' : job.state;
    job.lastError = job.state === 'waiting' ? null : job.lastError;
    job.nextAttemptAt = null;
    this.persist();
    this.schedule(0);
    return true;
  }

  /**
   * Sync now (Order sync page): every request not on its way is sent again
   * at once, oldest first; a failed one starts a new 2-hour window like Try
   * again. Answers how many were put back in line.
   */
  retryAll(): number {
    let n = 0;
    const at = new Date(this.now()).toISOString();
    for (const j of this.jobs) {
      if (j.state === 'sending') continue;
      if (j.state === 'failed') {
        j.retriedAt = at;
        j.state = 'waiting';
        j.lastError = null;
      }
      j.nextAttemptAt = null;
      n += 1;
    }
    if (n > 0) this.persist();
    this.schedule(0);
    return n;
  }

  /** Every retrying request is tried now (the connection is back). */
  kick(): void {
    let changed = false;
    for (const j of this.jobs) {
      if (j.state === 'retrying' && (j.nextAttemptAt || j.waitingForConnection)) {
        j.nextAttemptAt = null;
        changed = true;
      }
    }
    if (changed) this.persist();
    this.schedule(0);
  }

  /**
   * Marks the request's KOT as printed here, before it is printed, so the
   * next send tells the database. 'busy' while a send is in flight (that send
   * did not carry the mark: wait for it and ask again); 'gone' once it left
   * the queue (placed: the normal KOT path prints it); 'done' if already marked.
   */
  claimLocalKot(id: string, refs?: (job: QueueJob<P>) => OfflineRefs): 'claimed' | 'busy' | 'gone' | 'done' {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return 'gone';
    if (job.kotPrinted) return 'done';
    if (job.state === 'sending') return 'busy';
    job.kotPrinted = true;
    // Its temporary numbers are given once, with the first offline KOT, and kept (also if the print fails).
    if (refs && !job.offlineOrderRef) {
      const r = refs(job);
      job.offlineOrderRef = r.orderRef;
      job.offlineInvoiceRef = r.invoiceRef;
    }
    this.persist();
    return 'claimed';
  }

  /**
   * Gives a waiting request its temporary numbers now (the same ones its
   * offline KOT then prints), so New order's dialog shows them at once.
   * Not while a send is in flight (that send does not carry them): the KOT
   * gives them then. Answers the request's view, or null when it left.
   */
  assignOfflineRefs(id: string, refs: (job: QueueJob<P>) => OfflineRefs): OrderQueueJobView | null {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return null;
    if (!job.offlineOrderRef && job.state !== 'sending') {
      const r = refs(job);
      job.offlineOrderRef = r.orderRef;
      job.offlineInvoiceRef = r.invoiceRef;
      this.persist();
    }
    return view(job, this.now());
  }

  /** The local KOT did not print: take the mark back so the KOT prints after the order is placed. */
  releaseLocalKot(id: string): void {
    const job = this.jobs.find((j) => j.id === id);
    if (!job?.kotPrinted) return;
    if (job.state === 'sending') {
      // Too late to take back for this send; the order will say printed. Leave it and log.
      this.deps.log?.(`[orderQueue] ${id}: KOT failed while the order was being sent marked as printed; print it from the Orders list`);
      return;
    }
    job.kotPrinted = false;
    this.persist();
  }

  /** Copies of every queued request, oldest first. */
  list(): QueueJob<P>[] {
    return this.jobs.map((j) => ({ ...j }));
  }

  /** A copy of one queued request (for building its KOT). */
  get(id: string): QueueJob<P> | undefined {
    const j = this.jobs.find((x) => x.id === id);
    return j ? { ...j } : undefined;
  }

  /** Removes a request that is not being sent. Its callers get an error. */
  discard(id: string): boolean {
    const i = this.jobs.findIndex((j) => j.id === id);
    if (i < 0 || this.jobs[i].state === 'sending') return false;
    this.jobs.splice(i, 1);
    this.fingerprints.delete(id);
    this.settleWaiters(id, null, new Error('The order was removed from the queue.'));
    this.persist();
    return true;
  }

  status(): OrderQueueStatus {
    const now = this.now();
    return { jobs: this.jobs.map((j) => view(j, now)), updatedAt: new Date(now).toISOString() };
  }

  get size(): number {
    return this.jobs.length;
  }

  // -------------------------------------------------------------------------

  private removeWaiter(id: string, w: Waiter<R>): void {
    const list = (this.waiters.get(id) ?? []).filter((x) => x !== w);
    if (list.length) this.waiters.set(id, list);
    else this.waiters.delete(id);
  }

  private settleWaiters(id: string, result: R | null, err: Error | null): boolean {
    const list = this.waiters.get(id) ?? [];
    this.waiters.delete(id);
    for (const w of list) {
      if (err) w.reject(err);
      else w.resolve(result as R);
    }
    return list.length > 0;
  }

  private persist(): void {
    try {
      this.deps.store.save(this.jobs);
    } catch (err) {
      this.deps.log?.(`[orderQueue] could not save the queue: ${err instanceof Error ? err.message : err}`);
    }
    this.deps.onChange?.(this.status());
  }

  private schedule(ms: number): void {
    if (this.paused) return;
    if (this.timer != null) (this.deps.clearTimer ?? clearTimeout)(this.timer as ReturnType<typeof setTimeout>);
    this.timer = (this.deps.setTimer ?? setTimeout)(() => {
      this.timer = null;
      void this.pump();
    }, ms);
  }

  /** The next request to send: the oldest one that is not failed. Strict order. */
  private head(): QueueJob<P> | undefined {
    return this.jobs.find((j) => j.state !== 'failed');
  }

  private async pump(): Promise<void> {
    if (this.busy || this.paused) return;
    const job = this.head();
    if (!job) return;
    const now = this.now();
    const due = job.nextAttemptAt ? Date.parse(job.nextAttemptAt) : now;
    if (due > now) {
      this.schedule(due - now);
      return;
    }
    if (!job.kotPrinted && !this.deps.keepTrying?.(job) && now - Date.parse(job.retriedAt ?? job.createdAt) > (this.deps.maxAgeMs ?? MAX_AGE_MS)) {
      this.finishFailed(job, 'Not sent for 2 hours, so it stopped trying by itself. Check the Orders list, then try again from Order sync.');
      this.schedule(0);
      return;
    }

    if (this.deps.isOnline && !this.deps.isOnline()) {
      // Offline: do not try (no try counted), look again later or when the connection is back.
      const wait = this.deps.offlineRecheckMs ?? OFFLINE_RECHECK_MS;
      job.state = 'retrying';
      job.waitingForConnection = true;
      job.lastError = WAITING_FOR_CONNECTION;
      job.nextAttemptAt = new Date(now + wait).toISOString();
      this.persist();
      this.schedule(wait);
      return;
    }

    this.busy = true;
    job.state = 'sending';
    job.attempts += 1;
    job.nextAttemptAt = null;
    job.waitingForConnection = false;
    this.persist();
    try {
      const result = await withTimeout(this.deps.run(job), this.deps.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS);
      this.jobs = this.jobs.filter((j) => j !== job);
      this.recent.set(job.id, { at: this.now(), result });
      this.trimRecent();
      this.persist();
      const waited = this.settleWaiters(job.id, result, null);
      this.deps.onDone?.(job, result, waited);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.deps.classify(err) === 'retry') {
        job.state = 'retrying';
        job.lastError = msg;
        job.nextAttemptAt = new Date(this.now() + (this.deps.backoff ?? backoffMs)(job.attempts)).toISOString();
        this.deps.log?.(`[orderQueue] ${job.kind} ${job.id} try ${job.attempts} failed, retrying: ${msg}`);
        this.persist();
      } else {
        this.finishFailed(job, msg);
      }
    } finally {
      this.busy = false;
    }
    this.schedule(0);
  }

  private finishFailed(job: QueueJob<P>, msg: string): void {
    const waited = (this.waiters.get(job.id)?.length ?? 0) > 0;
    if (waited) {
      // Someone is looking at the screen: they get the error, the request leaves the queue.
      this.jobs = this.jobs.filter((j) => j !== job);
      this.fingerprints.delete(job.id);
      this.settleWaiters(job.id, null, new Error(msg));
    } else {
      job.state = 'failed';
      job.lastError = msg;
      job.nextAttemptAt = null;
    }
    this.deps.log?.(`[orderQueue] ${job.kind} ${job.id} failed: ${msg}`);
    this.persist();
    this.deps.onFailed?.(job, msg, waited);
  }

  private trimRecent(): void {
    const now = this.now();
    for (const [id, r] of this.recent) {
      if (now - r.at > RECENT_MS || this.recent.size > RECENT_KEEP) {
        this.recent.delete(id);
        if (!this.jobs.some((j) => j.id === id)) this.fingerprints.delete(id);
      }
    }
  }
}

/**
 * What makes two requests with the same id the same order: the payload
 * without its `display` part (table number, floor, who placed it), which is
 * only shown and may be filled in differently on a resend.
 */
function fingerprint(payload: unknown): string {
  return JSON.stringify(payload, (k, v) => {
    if (k === 'display') return undefined;
    return v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v as object).sort().map((key) => [key, (v as Record<string, unknown>)[key]]))
      : v;
  });
}

function view<P>(j: QueueJob<P>, now: number): OrderQueueJobView {
  const next = j.nextAttemptAt ? Date.parse(j.nextAttemptAt) : null;
  return {
    id: j.id,
    kind: j.kind,
    label: j.label,
    state: j.state,
    attempts: j.attempts,
    lastError: j.lastError,
    createdAt: j.createdAt,
    retryInSeconds: j.state === 'retrying' && next != null ? Math.max(0, Math.ceil((next - now) / 1000)) : null,
    ref: j.offlineOrderRef ?? queueRef(j.id),
    offlineOrderRef: j.offlineOrderRef ?? null,
    offlineInvoiceRef: j.offlineInvoiceRef ?? null,
    kotPrinted: j.kotPrinted === true,
    waitingForConnection: j.state === 'retrying' && j.waitingForConnection === true,
  };
}
