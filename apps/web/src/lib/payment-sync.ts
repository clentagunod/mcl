/**
 * Payment cache with delta sync: each device keeps its own copy of the payments the
 * workspace needs and, after one full download, reads from Firestore only what changed.
 *
 * Why: a plain listener on the payment range is billed one read per receipt on every page
 * load, new tab and app start. Receipts are append-mostly, so after the first download
 * this engine only listens to:
 * - receipts created after the last change it saw (`createdAt`, which the rules force
 *   to the server time),
 * - receipts corrected after it (`updatedAt`, stamped by `updatePayment`),
 * - receipt deletions after it (`receiptDeletions.deletedAt`; admins only).
 *
 * Some changes leave no trace in those feeds (Trash purges, Firebase console edits,
 * corrections from app builds older than `updatedAt`), so there are safety nets:
 * - every 3 hours, `count()` queries (1 read per 1,000 receipts) compare the server with
 *   the cache per month and per full-history client; a difference is narrowed down to
 *   one day (or one client) and only that is downloaded again;
 * - every 7 days, and on Settings -> "Rebuild cache", the whole plan is downloaded again.
 *
 * Firestore and storage are injected (`SyncRemote`, `SyncStore`), so this file is pure
 * logic, unit-tested in payment-sync.test.ts. See docs/firestore-read-budget.md.
 */
import type { Payment } from '../types';
import { addDays, isISODate, todayISO, type ISODate } from './dates';
import type { PaymentScopePlan } from './payment-scope';

export const SYNC_SCHEMA = 1;
export const FULL_SYNC_INTERVAL_MS = 7 * 24 * 60 * 60_000;
export const VERIFY_INTERVAL_MS = 3 * 60 * 60_000;
/** Change feeds restart this often (when something changed) so their result sets stay small. */
export const ROLL_INTERVAL_MS = 60 * 60_000;
/** Feeds start this long before the watermark, so changes saved moments apart are never missed. */
export const WATERMARK_OVERLAP_MS = 5 * 60_000;
/** Server times further than this ahead of the device clock are not trusted as a watermark. */
export const CLOCK_SKEW_MS = 10 * 60_000;
export const RETRY_MIN_MS = 5_000;
export const RETRY_MAX_MS = 5 * 60_000;
/** A receipt saved this very moment can be counted before its feed delivers it. */
export const RECHECK_DELAY_MS = 2_000;
/** A mismatched range holding at most this many receipts is downloaded instead of narrowed further. */
export const REPAIR_DOWNLOAD_LIMIT = 50;
const MAX_ORPHAN_CHECKS = 50;
const TICK_MS = 60_000;
const DAY_MS = 86_400_000;
const TRANSIENT_CODES = new Set(['unavailable', 'deadline-exceeded', 'aborted', 'internal', 'unknown', 'cancelled']);

/** One cached payment document. */
export interface SyncRecord {
  id: string;
  /** max(createdAt, updatedAt) in ms: an older copy never replaces a newer one. */
  version: number;
  /** Creation time (ms), set by the rules to the server time; null when missing. */
  createdAt: number | null;
  /** Raw region fields, kept even for invalid documents so cached counts match the server. */
  paymentDate: string | null;
  clientId: string | null;
  /** Null when the document failed validation (see `error`). */
  payment: Payment | null;
  error?: string;
}

/** Receipts dated in [from, to) (`to` omitted: no end), or every receipt of one client. */
export type SyncRegion = { kind: 'range'; from: ISODate; to?: ISODate } | { kind: 'client'; clientId: string };

/** A feed's whole current result set. `fromCache` snapshots are not confirmed by the server. */
export interface FeedSnapshot { fromCache: boolean; records: SyncRecord[] }
export interface Deletion { id: string; deletedAt: number | null }
export interface DeletionSnapshot { fromCache: boolean; deletions: Deletion[] }

export interface SyncRemote {
  /** Every payment in the region, read from the server. */
  fetch(region: SyncRegion): Promise<SyncRecord[]>;
  /** How many payments the server holds in the region. */
  count(region: SyncRegion): Promise<number>;
  /** Live payments whose `createdAt` / `updatedAt` is after `after` (ms). */
  listen(feed: 'created' | 'updated', after: number, next: (snapshot: FeedSnapshot) => void, fail: (error: unknown) => void): () => void;
  /** Live receipt deletions whose `deletedAt` is after `after` (ms). */
  listenDeletions(after: number, next: (snapshot: DeletionSnapshot) => void, fail: (error: unknown) => void): () => void;
}

export interface SyncMeta {
  schema: number;
  /** Every payment dated on/after this day is cached (null: no date range is cached). */
  since: ISODate | null;
  /** Clients whose whole payment history is cached. */
  clients: string[];
  /** Server time (ms) up to which every change seen by the feeds has been applied. */
  watermark: number;
  fullSyncAt: number;
  verifiedAt: number;
}

export type CoverageChange =
  /** After a full download: exactly these regions are cached. */
  | { kind: 'set'; since: ISODate; clients: string[] }
  /** Receipts dated in [from, to) were downloaded (`to: null`: no end). */
  | { kind: 'range'; from: ISODate; to: ISODate | null }
  /** Every receipt of this client was downloaded. */
  | { kind: 'client'; clientId: string };

/** One atomic change to the stored cache. */
export interface SyncCommit {
  /** Wipe the cache first (full download, rebuild). */
  clear?: boolean;
  /** Stored unless deleted for good, or older than the stored copy. */
  put?: SyncRecord[];
  remove?: string[];
  /** Deleted for good: removed and never stored again (deleted ids are never reused). */
  tombstones?: string[];
  coverage?: CoverageChange[];
  watermark?: number;
  fullSyncAt?: number;
  verifiedAt?: number;
}

export interface SyncSnapshot { records: SyncRecord[]; tombstones: string[]; meta: SyncMeta | null }

export interface SyncStore {
  load(): Promise<SyncSnapshot>;
  commit(change: SyncCommit): Promise<void>;
}

export interface PaymentSyncState {
  /** Valid cached payments of the current plan. */
  payments: Payment[];
  /** True until payments covering the plan can be shown for the first time. */
  loading: boolean;
  /** True when the shown payments are confirmed by the server. */
  fresh: boolean;
  error: unknown;
  /** Invalid documents in the plan, reported like the live feeds do. */
  invalid: string | null;
  lastFullSyncAt: number | null;
  lastVerifiedAt: number | null;
  rebuilding: boolean;
}

export interface PaymentSyncOptions {
  remote: SyncRemote;
  store: SyncStore;
  /** Listen to receipt deletions: admins only (collectors cannot read them). */
  tombstones?: boolean;
  now?: () => number;
  today?: () => ISODate;
}

// ---- Pure helpers ---------------------------------------------------------------------

export function inRegion(record: Pick<SyncRecord, 'paymentDate' | 'clientId'>, region: SyncRegion): boolean {
  if (region.kind === 'client') return record.clientId === region.clientId;
  return record.paymentDate !== null && record.paymentDate >= region.from && (region.to === undefined || record.paymentDate < region.to);
}

/** Dated on/after `since`, or belonging to one of `clients`. */
export function inCoverage(record: Pick<SyncRecord, 'paymentDate' | 'clientId'>, since: ISODate | null, clients: ReadonlySet<string>): boolean {
  return (since !== null && record.paymentDate !== null && record.paymentDate >= since) || (record.clientId !== null && clients.has(record.clientId));
}

function samePayment(a: Payment | null, b: Payment | null): boolean {
  if (!a || !b) return a === b;
  return a.amount === b.amount && a.paymentDate === b.paymentDate && a.clientId === b.clientId && a.loanId === b.loanId
    && a.collectorId === b.collectorId && a.collectorName === b.collectorName && (a.notes ?? '') === (b.notes ?? '')
    && (a.createdAt?.getTime() ?? null) === (b.createdAt?.getTime() ?? null);
}

/** Never an older version; an equal version only when something actually differs. */
export function shouldReplace(existing: SyncRecord | undefined, incoming: SyncRecord): boolean {
  if (!existing) return true;
  if (incoming.version !== existing.version) return incoming.version > existing.version;
  return existing.paymentDate !== incoming.paymentDate || existing.clientId !== incoming.clientId
    || existing.createdAt !== incoming.createdAt || existing.error !== incoming.error || !samePayment(existing.payment, incoming.payment);
}

const emptyMeta = (): SyncMeta => ({ schema: SYNC_SCHEMA, since: null, clients: [], watermark: 0, fullSyncAt: 0, verifiedAt: 0 });

/** Applies a commit's coverage and times to stored metadata. Shared by every store. */
export function mergeMeta(meta: SyncMeta | null, commit: SyncCommit): SyncMeta | null {
  const coverage = commit.coverage ?? [];
  const base = commit.clear ? null : meta;
  if (!coverage.length && commit.watermark === undefined && commit.fullSyncAt === undefined && commit.verifiedAt === undefined) return base;
  if (!base && !(coverage.some((change) => change.kind === 'set') && commit.watermark !== undefined)) {
    // Only a complete download may start a cache. Anything else (for example a late write
    // from another tab after a rebuild) must not claim coverage it does not hold.
    return null;
  }
  const next = base ? { ...base, clients: [...base.clients] } : emptyMeta();
  for (const change of coverage) {
    if (change.kind === 'set') {
      next.since = change.since;
      next.clients = [...new Set(change.clients)].sort();
    } else if (change.kind === 'client') {
      if (!next.clients.includes(change.clientId)) next.clients = [...next.clients, change.clientId].sort();
    } else if (next.since === null ? change.to === null : change.to === null || change.to >= next.since) {
      // Extends the cached range only when it joins it: a gap cannot be represented.
      if (next.since === null || change.from < next.since) next.since = change.from;
    }
  }
  if (commit.watermark !== undefined) next.watermark = Math.max(next.watermark, commit.watermark);
  if (commit.fullSyncAt !== undefined) next.fullSyncAt = Math.max(next.fullSyncAt, commit.fullSyncAt);
  if (commit.verifiedAt !== undefined) next.verifiedAt = Math.max(next.verifiedAt, commit.verifiedAt);
  return next;
}

/** Applies a commit to in-memory maps, with the same rules as the IndexedDB store. */
export function applyCommit(state: { records: Map<string, SyncRecord>; tombstones: Set<string>; meta: SyncMeta | null }, commit: SyncCommit): void {
  if (commit.clear) { state.records.clear(); state.tombstones.clear(); }
  for (const id of commit.remove ?? []) state.records.delete(id);
  for (const id of commit.tombstones ?? []) { state.tombstones.add(id); state.records.delete(id); }
  for (const record of commit.put ?? []) {
    if (state.tombstones.has(record.id)) continue;
    const existing = state.records.get(record.id);
    if (!existing || record.version >= existing.version) state.records.set(record.id, record);
  }
  state.meta = mergeMeta(state.meta, commit);
}

/** In-memory store: used by tests and when IndexedDB is unavailable. */
export function createMemorySyncStore(initial: Partial<SyncSnapshot> = {}): SyncStore & { snapshot(): SyncSnapshot } {
  const state = {
    records: new Map((initial.records ?? []).map((record) => [record.id, record] as const)),
    tombstones: new Set(initial.tombstones ?? []),
    meta: initial.meta ?? null,
  };
  const snapshot = (): SyncSnapshot => ({
    records: [...state.records.values()],
    tombstones: [...state.tombstones],
    meta: state.meta && { ...state.meta, clients: [...state.meta.clients] },
  });
  return {
    snapshot,
    async load() { return snapshot(); },
    async commit(change) { applyCommit(state, change); },
  };
}

function validMeta(meta: SyncMeta | null): meta is SyncMeta {
  return !!meta && meta.schema === SYNC_SCHEMA && Number.isFinite(meta.watermark) && meta.watermark > 0
    && Number.isFinite(meta.fullSyncAt) && meta.fullSyncAt > 0 && Number.isFinite(meta.verifiedAt)
    && Array.isArray(meta.clients) && (meta.since === null || isISODate(meta.since));
}

function dayNumber(iso: ISODate): number {
  const [year, month, day] = iso.split('-').map(Number);
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

function nextMonthStart(iso: ISODate): ISODate {
  const [year, month] = iso.split('-').map(Number);
  return month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
}

/** Month-sized check buckets covering [since, ∞); the last one has no end. */
export function monthBuckets(since: ISODate, today: ISODate): SyncRegion[] {
  const buckets: SyncRegion[] = [];
  let from = since;
  for (let to = nextMonthStart(from); to <= today; to = nextMonthStart(to)) {
    buckets.push({ kind: 'range', from, to });
    from = to;
  }
  buckets.push({ kind: 'range', from });
  return buckets;
}

/** Halves a range by days, or null when it spans a single day (an open end stops at today). */
export function splitRange(region: Extract<SyncRegion, { kind: 'range' }>, today: ISODate): [SyncRegion, SyncRegion] | null {
  const end = region.to ?? addDays(today, 1);
  const days = dayNumber(end) - dayNumber(region.from);
  if (days <= 1) return null;
  const middle = addDays(region.from, Math.floor(days / 2));
  return [{ kind: 'range', from: region.from, to: middle }, region.to === undefined ? { kind: 'range', from: middle } : { kind: 'range', from: middle, to: region.to }];
}

export function planRegions(plan: PaymentScopePlan): SyncRegion[] {
  return [{ kind: 'range', from: plan.since }, ...plan.fullHistoryClientIds.map((clientId): SyncRegion => ({ kind: 'client', clientId }))];
}

export function isTransientSyncError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code: unknown }).code : undefined;
  return typeof code === 'string' && TRANSIENT_CODES.has(code);
}

/** Collects one batch of changes; the last operation on an id wins. */
class CommitBuilder {
  private readonly puts = new Map<string, SyncRecord>();
  private readonly removes = new Set<string>();
  private readonly buried = new Set<string>();
  extra: Omit<SyncCommit, 'put' | 'remove' | 'tombstones'> = {};
  put(record: SyncRecord) { this.removes.delete(record.id); this.puts.set(record.id, record); }
  remove(id: string) { this.puts.delete(id); this.removes.add(id); }
  tombstone(id: string) { this.puts.delete(id); this.removes.delete(id); this.buried.add(id); }
  build(): SyncCommit | null {
    const commit: SyncCommit = { ...this.extra };
    if (this.puts.size) commit.put = [...this.puts.values()];
    if (this.removes.size) commit.remove = [...this.removes];
    if (this.buried.size) commit.tombstones = [...this.buried];
    return Object.keys(commit).length ? commit : null;
  }
}

interface Feed { confirmed: boolean; ids: Set<string> | null }
interface FeedSet { startedAt: number; startWatermark: number; feeds: Feed[]; stops: (() => void)[] }
type Task = 'initial' | 'periodic' | 'reset' | 'backfill' | 'verify' | 'repair';

// ---- Engine ---------------------------------------------------------------------------

export class PaymentSync {
  private readonly remote: SyncRemote;
  private readonly store: SyncStore;
  private readonly withTombstones: boolean;
  private readonly now: () => number;
  private readonly today: () => ISODate;

  private records = new Map<string, SyncRecord>();
  private tombstoned = new Set<string>();
  private meta: SyncMeta | null = null;
  private loaded = false;
  private started = false;
  private stopped = false;
  private persist = true;
  private writes: Promise<void> = Promise.resolve();

  private plan: PaymentScopePlan | null = null;
  private planKey = '';
  private planClients = new Set<string>();
  private knownClients: ReadonlySet<string> | null = null;

  private active: FeedSet | null = null;
  private rolling: FeedSet | null = null;
  /** Highest trusted change time seen by the feeds; persisted once every feed is confirmed. */
  private observed = 0;

  private running = false;
  private rerun = false;
  private task: Task | null = null;
  private resetPending = false;
  private rebuildWaiters: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  private settled = false;
  private verified = false;
  private taskError: unknown = null;
  private feedError: unknown = null;
  private blocked = false;
  private retrying = false;
  private retryDelay = RETRY_MIN_MS;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private tickTimer: ReturnType<typeof setInterval> | undefined;

  /** Ids changed by the feeds while a download runs, so its older copy cannot undo them. */
  private journalStart: number | null = null;
  private sequence = 0;
  private touched = new Map<string, number>();

  private dirty = true;
  private view: { payments: Payment[]; invalid: string | null } = { payments: [], invalid: null };
  private state: PaymentSyncState;
  private readonly subscribers = new Set<(state: PaymentSyncState) => void>();

  constructor(options: PaymentSyncOptions) {
    this.remote = options.remote;
    this.store = options.store;
    this.withTombstones = options.tombstones ?? true;
    this.now = options.now ?? (() => Date.now());
    this.today = options.today ?? (() => todayISO());
    this.state = this.computeState();
  }

  getState(): PaymentSyncState { return this.state; }

  subscribe(listener: (state: PaymentSyncState) => void): () => void {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    this.store.load().then(
      (snapshot) => this.adopt(snapshot),
      () => {
        // An unreadable cache only costs a fresh download; keep this session in memory.
        this.persist = false;
        this.adopt({ records: [], tombstones: [], meta: null });
      },
    );
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopFeeds();
    clearTimeout(this.retryTimer);
    clearInterval(this.tickTimer);
    this.subscribers.clear();
  }

  setPlan(plan: PaymentScopePlan): void {
    const clients = [...new Set(plan.fullHistoryClientIds)].sort();
    const key = JSON.stringify([plan.since, clients]);
    if (key === this.planKey) return;
    this.planKey = key;
    this.plan = { since: plan.since, fullHistoryClientIds: clients };
    this.planClients = new Set(clients);
    this.dirty = true;
    this.emit();
    this.kick();
  }

  /** Current clients: receipts of other clients are checked when Trash purges may have removed them. */
  setKnownClients(ids: Iterable<string>): void {
    this.knownClients = new Set(ids);
  }

  /** Clears this device's cache and downloads the plan again. */
  rebuild(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const done = new Promise<void>((resolve, reject) => this.rebuildWaiters.push({ resolve, reject }));
    this.resetPending = true;
    this.unblock();
    this.emit();
    this.kick();
    return done;
  }

  /** Retry now: the network is back or the tab became visible. */
  poke(): void {
    if (this.stopped) return;
    this.unblock();
    this.kick();
  }

  private unblock(): void {
    this.blocked = false;
    this.retrying = false;
    this.retryDelay = RETRY_MIN_MS;
    clearTimeout(this.retryTimer);
  }

  private adopt(snapshot: SyncSnapshot): void {
    if (this.stopped) return;
    if (validMeta(snapshot.meta)) {
      for (const record of snapshot.records) this.records.set(record.id, record);
      for (const id of snapshot.tombstones) this.tombstoned.add(id);
      this.meta = snapshot.meta;
      this.observed = snapshot.meta.watermark;
      this.verified = !this.isDue(snapshot.meta.verifiedAt, VERIFY_INTERVAL_MS);
    }
    // Without valid metadata, leftovers are ignored: the first download clears the store.
    this.loaded = true;
    this.dirty = true;
    this.emit();
    this.kick();
  }

  private isDue(at: number, interval: number): boolean {
    const now = this.now();
    // A time far in the future means the clock moved back: do not wait for it.
    return now - at >= interval || at - now > CLOCK_SKEW_MS;
  }

  // ---- Task loop: one download or check at a time ----

  private kick(): void {
    if (this.stopped || !this.loaded || !this.plan) return;
    // A signal that arrives while the loop is finishing must not be lost.
    if (this.running) { this.rerun = true; return; }
    this.running = true;
    this.rerun = false;
    void this.loop().finally(() => {
      this.running = false;
      this.emit();
      if (this.rerun) this.kick();
    });
  }

  private async loop(): Promise<void> {
    while (!this.stopped && !this.blocked && !this.retrying) {
      const next = this.nextTask();
      if (!next) return;
      const [task, run] = next;
      this.task = task;
      this.emit();
      try {
        await run();
        if (this.stopped) return;
        this.taskError = null;
        this.retryDelay = RETRY_MIN_MS;
      } catch (error) {
        if (this.stopped) return;
        if (task === 'reset') this.rebuildWaiters.splice(0).forEach((waiter) => waiter.reject(error));
        this.fail(error, 'task');
        return;
      } finally {
        this.task = null;
      }
      this.emit();
    }
  }

  private nextTask(): [Task, () => Promise<void>] | null {
    const plan = this.plan!;
    if (this.resetPending) return ['reset', () => this.fullSync(plan, 'reset')];
    if (!this.meta) return ['initial', () => this.fullSync(plan, 'initial')];
    if (this.isDue(this.meta.fullSyncAt, FULL_SYNC_INTERVAL_MS)) return ['periodic', () => this.fullSync(plan, 'periodic')];
    this.ensureFeeds();
    const gaps = this.coverageGaps(plan);
    if (gaps.length) return ['backfill', () => this.backfill(gaps)];
    if (this.isDue(this.meta.verifiedAt, VERIFY_INTERVAL_MS) && this.feedsConfirmed()) return ['verify', () => this.verify(plan)];
    return null;
  }

  private fail(error: unknown, source: 'task' | 'feed'): void {
    if (source === 'task') this.taskError = error; else this.feedError = error;
    if (!isTransientSyncError(error)) { this.blocked = true; return; }
    this.retrying = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { this.retrying = false; this.kick(); }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
  }

  private tick(): void {
    if (this.stopped) return;
    this.maybeRoll();
    this.kick();
  }

  // ---- Full download ----

  /**
   * Downloads the whole plan with the feeds stopped, then restarts them from the
   * download's own watermark: nothing changes underneath it and nothing is missed.
   */
  private async fullSync(plan: PaymentScopePlan, mode: 'initial' | 'periodic' | 'reset'): Promise<void> {
    this.stopFeeds();
    if (mode === 'periodic' && await this.adoptRecentDownload()) return;
    const fetched = (await Promise.all(planRegions(plan).map((region) => this.remote.fetch(region)))).flat();
    if (this.stopped) return;
    const now = this.now();
    // Never 0: feeds starting from the beginning of time would read every receipt ever saved.
    let watermark = Date.parse(`${plan.since}T00:00:00+08:00`);
    if (mode === 'periodic' && this.meta) watermark = Math.max(watermark, this.meta.watermark);
    for (const record of fetched) {
      if (record.createdAt !== null) watermark = Math.max(watermark, Math.min(record.createdAt, now + CLOCK_SKEW_MS));
    }
    this.records = new Map(fetched.map((record) => [record.id, record]));
    this.tombstoned = new Set();
    const commit: SyncCommit = {
      clear: true,
      put: [...this.records.values()],
      coverage: [{ kind: 'set', since: plan.since, clients: plan.fullHistoryClientIds }],
      watermark,
      fullSyncAt: now,
      verifiedAt: now,
    };
    this.meta = mergeMeta(null, commit);
    this.observed = watermark;
    this.verified = true;
    this.dirty = true;
    this.write(commit);
    if (mode === 'reset') {
      this.resetPending = false;
      this.rebuildWaiters.splice(0).forEach((waiter) => waiter.resolve());
    }
  }

  /**
   * Another tab of this browser may have just downloaded everything: reuse its result from
   * the shared store, exactly as a page reload would, instead of downloading it again.
   */
  private async adoptRecentDownload(): Promise<boolean> {
    if (!this.persist) return false;
    let stored: SyncSnapshot;
    try {
      await this.writes; // this tab's own pending writes land first
      stored = await this.store.load();
    } catch {
      return false;
    }
    if (this.stopped || !validMeta(stored.meta) || this.isDue(stored.meta.fullSyncAt, FULL_SYNC_INTERVAL_MS)) return false;
    this.records = new Map(stored.records.map((record) => [record.id, record]));
    this.tombstoned = new Set(stored.tombstones);
    this.meta = stored.meta;
    this.observed = stored.meta.watermark;
    this.verified ||= !this.isDue(stored.meta.verifiedAt, VERIFY_INTERVAL_MS);
    this.dirty = true;
    return true;
  }

  // ---- Coverage ----

  private coverageGaps(plan: PaymentScopePlan): { region: SyncRegion; coverage: CoverageChange }[] {
    const meta = this.meta!;
    const gaps: { region: SyncRegion; coverage: CoverageChange }[] = [];
    if (meta.since === null) gaps.push({ region: { kind: 'range', from: plan.since }, coverage: { kind: 'range', from: plan.since, to: null } });
    else if (plan.since < meta.since) gaps.push({ region: { kind: 'range', from: plan.since, to: meta.since }, coverage: { kind: 'range', from: plan.since, to: meta.since } });
    const covered = new Set(meta.clients);
    for (const clientId of plan.fullHistoryClientIds) {
      if (!covered.has(clientId)) gaps.push({ region: { kind: 'client', clientId }, coverage: { kind: 'client', clientId } });
    }
    return gaps;
  }

  private covers(plan: PaymentScopePlan): boolean {
    return !!this.meta && this.coverageGaps(plan).length === 0;
  }

  private async backfill(gaps: { region: SyncRegion; coverage: CoverageChange }[]): Promise<void> {
    await this.replaceRegions(gaps.map((gap) => gap.region), { coverage: gaps.map((gap) => gap.coverage) });
  }

  /** Downloads regions while the feeds keep running, then replaces their cached contents. */
  private async replaceRegions(regions: SyncRegion[], extra: Omit<SyncCommit, 'put' | 'remove' | 'tombstones'> = {}): Promise<void> {
    const since = this.beginJournal();
    try {
      const fetched = (await Promise.all(regions.map((region) => this.remote.fetch(region)))).flat();
      if (this.stopped) return;
      const commit = new CommitBuilder();
      const ids = new Set<string>();
      for (const record of fetched) {
        ids.add(record.id);
        if (this.touchedSince(record.id, since) || this.tombstoned.has(record.id)) continue;
        if (!shouldReplace(this.records.get(record.id), record)) continue;
        this.records.set(record.id, record);
        commit.put(record);
        this.dirty = true;
      }
      for (const record of [...this.records.values()]) {
        if (ids.has(record.id) || this.touchedSince(record.id, since)) continue;
        if (!regions.some((region) => inRegion(record, region))) continue;
        this.records.delete(record.id);
        commit.remove(record.id);
        this.dirty = true;
      }
      commit.extra = extra;
      this.commitBatch(commit);
    } finally {
      this.endJournal();
    }
  }

  // ---- Verification ----

  private async verify(plan: PaymentScopePlan): Promise<void> {
    const regions: SyncRegion[] = [
      ...monthBuckets(plan.since, this.today()),
      ...plan.fullHistoryClientIds.map((clientId): SyncRegion => ({ kind: 'client', clientId })),
    ];
    let mismatched = await this.mismatches(regions);
    if (this.stopped) return;
    if (mismatched.length) {
      await this.wait(RECHECK_DELAY_MS);
      if (this.stopped) return;
      mismatched = await this.mismatches(mismatched.map((item) => item.region));
      if (this.stopped) return;
    }
    if (this.knownClients && mismatched.some((item) => this.localCount(item.region) > item.server)) {
      await this.dropPurgedClients(this.knownClients);
      if (this.stopped) return;
      mismatched = mismatched.filter((item) => this.localCount(item.region) !== item.server);
    }
    if (mismatched.length) {
      this.task = 'repair';
      this.emit();
      for (const item of mismatched) {
        await this.repair(item.region, item.server);
        if (this.stopped) return;
      }
    }
    const commit: SyncCommit = { verifiedAt: this.now() };
    this.meta = mergeMeta(this.meta, commit);
    this.verified = true;
    this.write(commit);
  }

  private async mismatches(regions: SyncRegion[]): Promise<{ region: SyncRegion; server: number }[]> {
    const counts = await Promise.all(regions.map((region) => this.remote.count(region)));
    return regions.map((region, index) => ({ region, server: counts[index] })).filter((item) => item.server !== this.localCount(item.region));
  }

  private localCount(region: SyncRegion): number {
    let count = 0;
    for (const record of this.records.values()) if (inRegion(record, region)) count += 1;
    return count;
  }

  /** Narrows a mismatch down by halves, then downloads only the differing part. */
  private async repair(region: SyncRegion, server: number): Promise<void> {
    const halves = region.kind === 'range' && server > REPAIR_DOWNLOAD_LIMIT ? splitRange(region, this.today()) : null;
    if (!halves) { await this.replaceRegions([region]); return; }
    const [left, right] = halves;
    const leftServer = await this.remote.count(left);
    if (this.stopped) return;
    if (leftServer !== this.localCount(left)) await this.repair(left, leftServer);
    if (this.stopped) return;
    const rightServer = server - leftServer;
    if (rightServer !== this.localCount(right)) await this.repair(right, rightServer);
  }

  /**
   * Trash purges delete a client's receipts without a deletion record. Receipts of clients
   * that are no longer listed are dropped when the server holds none for that client.
   */
  private async dropPurgedClients(known: ReadonlySet<string>): Promise<void> {
    const orphans = [...new Set([...this.records.values()].map((record) => record.clientId))]
      .filter((clientId): clientId is string => clientId !== null && !known.has(clientId))
      .slice(0, MAX_ORPHAN_CHECKS);
    if (!orphans.length) return;
    const since = this.beginJournal();
    try {
      const counts = await Promise.all(orphans.map((clientId) => this.remote.count({ kind: 'client', clientId })));
      if (this.stopped) return;
      const gone = new Set(orphans.filter((_, index) => counts[index] === 0));
      const commit = new CommitBuilder();
      for (const record of [...this.records.values()]) {
        if (record.clientId === null || !gone.has(record.clientId) || this.touchedSince(record.id, since)) continue;
        this.records.delete(record.id);
        commit.remove(record.id);
        this.dirty = true;
      }
      this.commitBatch(commit);
    } finally {
      this.endJournal();
    }
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
  }

  // ---- Change feeds ----

  private ensureFeeds(): void {
    if (!this.active && this.meta) this.openFeeds(this.meta.watermark, 'active');
  }

  private feedsConfirmed(): boolean {
    return !!this.active && this.active.feeds.every((feed) => feed.confirmed);
  }

  private openFeeds(watermark: number, role: 'active' | 'rolling'): void {
    const set: FeedSet = { startedAt: this.now(), startWatermark: watermark, feeds: [], stops: [] };
    this[role] = set;
    const after = watermark - WATERMARK_OVERLAP_MS;
    const fail = (error: unknown) => this.onFeedError(set, error);
    for (const kind of ['created', 'updated'] as const) {
      const feed: Feed = { confirmed: false, ids: null };
      set.feeds.push(feed);
      set.stops.push(this.remote.listen(kind, after, (snapshot) => this.onRecords(set, feed, snapshot), fail));
    }
    if (this.withTombstones) {
      const feed: Feed = { confirmed: false, ids: null };
      set.feeds.push(feed);
      set.stops.push(this.remote.listenDeletions(after, (snapshot) => this.onDeletions(set, feed, snapshot), fail));
    }
  }

  private stopFeeds(): void {
    for (const set of [this.active, this.rolling]) set?.stops.forEach((stop) => stop());
    this.active = null;
    this.rolling = null;
  }

  private live(set: FeedSet): boolean {
    return !this.stopped && (set === this.active || set === this.rolling);
  }

  private onRecords(set: FeedSet, feed: Feed, snapshot: FeedSnapshot): void {
    if (!this.live(set)) return;
    if (snapshot.fromCache) { feed.confirmed = false; this.emit(); return; }
    const commit = new CommitBuilder();
    const ids = new Set<string>();
    for (const record of snapshot.records) {
      ids.add(record.id);
      this.observe(record.createdAt);
      this.touch(record.id);
      if (this.tombstoned.has(record.id) || !shouldReplace(this.records.get(record.id), record)) continue;
      this.records.set(record.id, record);
      commit.put(record);
      this.dirty = true;
    }
    // Left the result set: the receipt was deleted (for example by a Trash purge).
    for (const id of feed.ids ?? []) {
      if (ids.has(id)) continue;
      this.touch(id);
      if (this.records.delete(id)) { commit.remove(id); this.dirty = true; }
    }
    feed.ids = ids;
    feed.confirmed = true;
    this.afterFeedChange(set, commit);
  }

  private onDeletions(set: FeedSet, feed: Feed, snapshot: DeletionSnapshot): void {
    if (!this.live(set)) return;
    if (snapshot.fromCache) { feed.confirmed = false; this.emit(); return; }
    const commit = new CommitBuilder();
    for (const deletion of snapshot.deletions) {
      this.observe(deletion.deletedAt);
      this.touch(deletion.id);
      const existed = this.records.delete(deletion.id);
      if (existed) this.dirty = true;
      if (existed || !this.tombstoned.has(deletion.id)) commit.tombstone(deletion.id);
      this.tombstoned.add(deletion.id);
    }
    feed.confirmed = true;
    this.afterFeedChange(set, commit);
  }

  private afterFeedChange(set: FeedSet, commit: CommitBuilder): void {
    if (set === this.rolling && set.feeds.every((feed) => feed.confirmed)) {
      this.active?.stops.forEach((stop) => stop());
      this.active = set;
      this.rolling = null;
    }
    if (this.feedsConfirmed()) {
      this.feedError = null;
      // Every feed is caught up: changes up to the observed time are all applied.
      if (this.meta && this.observed > this.meta.watermark) commit.extra = { watermark: this.observed };
    }
    this.commitBatch(commit);
    this.emit();
    this.kick();
  }

  private onFeedError(set: FeedSet, error: unknown): void {
    if (!this.live(set)) return;
    // A failed listener is closed by Firestore: restart every feed from the watermark.
    this.stopFeeds();
    this.fail(error, 'feed');
    this.emit();
  }

  private observe(time: number | null): void {
    if (time !== null) this.observed = Math.max(this.observed, Math.min(time, this.now() + CLOCK_SKEW_MS));
  }

  /** Restarts the feeds from the current watermark, so a reconnect never re-reads hours of changes. */
  private maybeRoll(): void {
    const set = this.active;
    if (!set || this.rolling || !this.meta || !this.feedsConfirmed()) return;
    if (this.now() - set.startedAt < ROLL_INTERVAL_MS || this.meta.watermark <= set.startWatermark) return;
    this.openFeeds(this.meta.watermark, 'rolling');
  }

  // ---- Journal ----

  private beginJournal(): number {
    this.journalStart = this.sequence;
    return this.sequence;
  }

  private endJournal(): void {
    this.journalStart = null;
    this.touched.clear();
  }

  private touch(id: string): void {
    if (this.journalStart !== null) this.touched.set(id, ++this.sequence);
  }

  private touchedSince(id: string, since: number): boolean {
    return (this.touched.get(id) ?? -1) > since;
  }

  // ---- Persistence ----

  private commitBatch(builder: CommitBuilder): void {
    const commit = builder.build();
    if (!commit) return;
    this.meta = mergeMeta(this.meta, commit);
    this.write(commit);
  }

  private write(commit: SyncCommit): void {
    if (!this.persist) return;
    this.writes = this.writes
      .then(() => (this.persist ? this.store.commit(commit) : undefined))
      .catch(() => {
        if (!this.persist) return;
        // A partly saved cache could hide changes on the next start: wipe it and keep this
        // session in memory only (the next start downloads again).
        this.persist = false;
        return this.store.commit({ clear: true }).catch(() => undefined);
      });
  }

  // ---- State ----

  private computeState(): PaymentSyncState {
    const plan = this.plan;
    if (this.dirty) {
      this.view = plan ? this.buildView(plan) : { payments: [], invalid: null };
      this.dirty = false;
    }
    const covered = !!plan && this.loaded && this.covers(plan);
    if (covered) this.settled = true;
    const error = this.taskError ?? this.feedError;
    const working = this.task !== null && this.task !== 'verify';
    return {
      payments: this.view.payments,
      loading: !this.settled && !error,
      fresh: covered && this.feedsConfirmed() && this.verified && !error && !this.view.invalid && !working && !this.resetPending,
      error,
      invalid: this.view.invalid,
      lastFullSyncAt: this.meta?.fullSyncAt ?? null,
      lastVerifiedAt: this.meta?.verifiedAt ?? null,
      rebuilding: this.resetPending,
    };
  }

  private buildView(plan: PaymentScopePlan): { payments: Payment[]; invalid: string | null } {
    const payments: Payment[] = [];
    let invalid = 0;
    let first = '';
    for (const record of this.records.values()) {
      if (!inCoverage(record, plan.since, this.planClients)) continue;
      if (record.payment) payments.push(record.payment);
      else {
        invalid += 1;
        first ||= record.error ?? `Payment ${record.id} has invalid details.`;
      }
    }
    return { payments, invalid: invalid ? `${invalid} invalid record(s) excluded from this view. ${first} Totals may be incomplete.` : null };
  }

  private emit(): void {
    if (this.stopped) return;
    const next = this.computeState();
    const previous = this.state;
    if ((Object.keys(next) as (keyof PaymentSyncState)[]).every((key) => next[key] === previous[key])) return;
    this.state = next;
    for (const listener of [...this.subscribers]) listener(next);
  }
}
