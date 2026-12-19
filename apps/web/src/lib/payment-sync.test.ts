import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyCommit, CLOCK_SKEW_MS, createMemorySyncStore, inRegion, mergeMeta, monthBuckets, PaymentSync, RETRY_MIN_MS, splitRange,
  SYNC_SCHEMA, WATERMARK_OVERLAP_MS,
  type DeletionSnapshot, type FeedSnapshot, type SyncMeta, type SyncRecord, type SyncRegion, type SyncRemote, type SyncStore,
} from './payment-sync';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-19T02:00:00Z');
const TODAY = '2026-12-19';
const PLAN = { since: '2026-11-01', fullHistoryClientIds: ['old'] };
let clock = T0;

interface ServerDoc { id: string; clientId: string; paymentDate: string; amount: number; createdAt: number | null; updatedAt?: number; invalid?: boolean }
interface Listener {
  kind: 'created' | 'updated' | 'deleted';
  after: number;
  active: boolean;
  deliver: (fromCache: boolean) => void;
  send: (snapshot: FeedSnapshot | DeletionSnapshot) => void;
  fail: (error: unknown) => void;
}

const doc = (id: string, clientId: string, paymentDate: string, createdAt: number | null, extra: Partial<ServerDoc> = {}): ServerDoc =>
  ({ id, clientId, paymentDate, amount: 100, createdAt, ...extra });

const toRecord = (source: ServerDoc): SyncRecord => ({
  id: source.id,
  version: Math.max(source.createdAt ?? 0, source.updatedAt ?? 0),
  createdAt: source.createdAt,
  paymentDate: source.paymentDate,
  clientId: source.clientId,
  payment: source.invalid ? null : {
    id: source.id, clientId: source.clientId, amount: source.amount, paymentDate: source.paymentDate,
    collectorId: 'collector', collectorName: 'Collector', notes: '', createdAt: source.createdAt === null ? null : new Date(source.createdAt),
  },
  ...(source.invalid ? { error: `Payment ${source.id} has invalid financial details.` } : {}),
});

/** Firestore stand-in: one-shot reads see the server state at call time; feeds deliver on `flush`. */
class FakeRemote implements SyncRemote {
  docs = new Map<string, ServerDoc>();
  deletions = new Map<string, number>();
  fetches: SyncRegion[] = [];
  counts: SyncRegion[] = [];
  listeners: Listener[] = [];
  /** The next one-shot reads fail with these errors, in order. */
  failures: unknown[] = [];
  hold = false;
  private held: (() => void)[] = [];

  add(...docs: ServerDoc[]) { for (const item of docs) this.docs.set(item.id, item); }
  remove(id: string, tombstoneAt?: number) {
    this.docs.delete(id);
    if (tombstoneAt !== undefined) this.deletions.set(id, tombstoneAt);
  }
  release() { this.hold = false; this.held.splice(0).forEach((resolve) => resolve()); }
  active() { return this.listeners.filter((listener) => listener.active); }
  feed(kind: Listener['kind']) { return this.active().find((listener) => listener.kind === kind)!; }
  /** Every live listener receives its current result set. */
  flush(fromCache = false) { for (const listener of this.active()) listener.deliver(fromCache); }

  private read<T>(compute: () => T): Promise<T> {
    if (this.failures.length) return Promise.reject(this.failures.shift());
    const result = compute();
    if (!this.hold) return Promise.resolve(result);
    return new Promise((resolve) => { this.held.push(() => resolve(result)); });
  }
  private inRegion(region: SyncRegion) { return [...this.docs.values()].filter((item) => inRegion(item, region)); }

  fetch(region: SyncRegion) { this.fetches.push(region); return this.read(() => this.inRegion(region).map(toRecord)); }
  count(region: SyncRegion) { this.counts.push(region); return this.read(() => this.inRegion(region).length); }
  listen(kind: 'created' | 'updated', after: number, next: (snapshot: FeedSnapshot) => void, fail: (error: unknown) => void) {
    const field = kind === 'created' ? 'createdAt' : 'updatedAt';
    return this.register(kind, after, fail, (snapshot) => next(snapshot as FeedSnapshot), (fromCache) => next({
      fromCache,
      records: fromCache ? [] : [...this.docs.values()].filter((item) => (item[field] ?? -Infinity) > after).map(toRecord),
    }));
  }
  listenDeletions(after: number, next: (snapshot: DeletionSnapshot) => void, fail: (error: unknown) => void) {
    return this.register('deleted', after, fail, (snapshot) => next(snapshot as DeletionSnapshot), (fromCache) => next({
      fromCache,
      deletions: fromCache ? [] : [...this.deletions].filter(([, at]) => at > after).map(([id, deletedAt]) => ({ id, deletedAt })),
    }));
  }
  private register(kind: Listener['kind'], after: number, fail: Listener['fail'], send: Listener['send'], deliver: Listener['deliver']) {
    const listener: Listener = { kind, after, active: true, deliver, send, fail };
    this.listeners.push(listener);
    return () => { listener.active = false; };
  }
}

async function settle() { for (let turn = 0; turn < 100; turn += 1) await Promise.resolve(); }
/** Runs fake timers in small steps so promise chains between timers complete. */
async function runFor(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1_000) { await vi.advanceTimersByTimeAsync(1_000); await settle(); }
}
/** Moves the engine clock, then lets one minute of timers (ticks, rechecks) run. */
async function advance(ms: number) { clock += ms; await runFor(65_000); }

function setup({ store = createMemorySyncStore(), remote = new FakeRemote(), tombstones }: { store?: SyncStore; remote?: FakeRemote; tombstones?: boolean } = {}) {
  const sync = new PaymentSync({ remote, store, tombstones, now: () => clock, today: () => TODAY });
  return { remote, store, sync };
}

const ids = (sync: PaymentSync) => sync.getState().payments.map((payment) => payment.id).sort();
const seed = (remote: FakeRemote) => remote.add(
  doc('a', 'c1', '2026-11-05', T0 - 40 * DAY),
  doc('b', 'c1', '2026-12-18', T0 - DAY),
  doc('c', 'old', '2026-09-10', T0 - 100 * DAY),
  doc('x', 'c2', '2026-09-10', T0 - 100 * DAY),
);

async function synced(options: Parameters<typeof setup>[0] = {}) {
  const context = setup(options);
  if (!options.remote) seed(context.remote);
  context.sync.start();
  context.sync.setPlan(PLAN);
  await settle();
  context.remote.flush();
  await settle();
  return context;
}

beforeEach(() => {
  clock = T0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => { vi.useRealTimers(); });

describe('payment cache: first download and restarts', () => {
  it('downloads the plan once, then serves restarts from the cache with change feeds only', async () => {
    const store = createMemorySyncStore();
    const first = setup({ store });
    seed(first.remote);
    first.sync.start();
    expect(first.sync.getState().loading).toBe(true);
    first.sync.setPlan(PLAN);
    await settle();
    expect(first.remote.fetches).toEqual([{ kind: 'range', from: '2026-11-01' }, { kind: 'client', clientId: 'old' }]);
    // Receipts outside the plan (client c2, before `since`) are neither read nor shown.
    expect(ids(first.sync)).toEqual(['a', 'b', 'c']);
    expect(first.sync.getState()).toMatchObject({ loading: false, fresh: false });
    const after = T0 - DAY - WATERMARK_OVERLAP_MS;
    expect(first.remote.active().map((listener) => [listener.kind, listener.after])).toEqual([['created', after], ['updated', after], ['deleted', after]]);
    first.remote.flush();
    await settle();
    expect(first.sync.getState().fresh).toBe(true);
    first.sync.stop();
    expect(first.remote.active()).toEqual([]);

    clock += MINUTE;
    const second = setup({ store });
    seed(second.remote);
    second.sync.start();
    second.sync.setPlan(PLAN);
    await settle();
    expect(second.remote.fetches).toEqual([]);
    expect(ids(second.sync)).toEqual(['a', 'b', 'c']);
    expect(second.sync.getState()).toMatchObject({ loading: false, fresh: false });
    second.remote.flush();
    await settle();
    expect(second.sync.getState().fresh).toBe(true);
    expect(second.remote.counts).toEqual([]);
    second.sync.stop();
  });

  it('checks counts before reporting fresh data when the last check is older than 3 hours', async () => {
    const store = createMemorySyncStore();
    (await synced({ store })).sync.stop();
    clock += 4 * HOUR;
    const { remote, sync } = setup({ store });
    seed(remote);
    sync.start();
    sync.setPlan(PLAN);
    await settle();
    remote.hold = true;
    remote.flush();
    await settle();
    expect(remote.counts.length).toBeGreaterThan(0);
    expect(sync.getState().fresh).toBe(false);
    remote.release();
    await settle();
    expect(sync.getState().fresh).toBe(true);
    expect(sync.getState().lastVerifiedAt).toBe(clock);
    expect(remote.fetches).toEqual([]);
    sync.stop();
  });

  it('downloads again instead of replaying changes when the last full download is a week old', async () => {
    const store = createMemorySyncStore();
    (await synced({ store })).sync.stop();
    clock += 8 * DAY;
    const { remote, sync } = setup({ store });
    seed(remote);
    remote.add(doc('new', 'c1', '2026-12-19', clock - HOUR));
    sync.start();
    sync.setPlan(PLAN);
    await settle();
    expect(remote.fetches).toHaveLength(2);
    // The feeds start from the new download, not from a week ago.
    expect(remote.active().every((listener) => listener.after === clock - HOUR - WATERMARK_OVERLAP_MS)).toBe(true);
    expect(ids(sync)).toContain('new');
    sync.stop();
  });
});

describe('payment cache: change feeds', () => {
  it('applies new receipts, corrections and deletions, and never undoes them with older copies', async () => {
    const { remote, sync, store } = await synced();
    remote.add(doc('n', 'c1', TODAY, T0 + 1_000));
    remote.flush();
    await settle();
    expect(ids(sync)).toContain('n');
    expect((store as ReturnType<typeof createMemorySyncStore>).snapshot().meta?.watermark).toBe(T0 + 1_000);

    remote.add({ ...remote.docs.get('b')!, amount: 99, updatedAt: T0 + 2_000 });
    remote.flush();
    await settle();
    expect(sync.getState().payments.find((payment) => payment.id === 'b')?.amount).toBe(99);

    // A lagging feed delivers the pre-correction copy: it must not win.
    const created = remote.feed('created');
    const stale = [...remote.docs.values()].filter((item) => (item.createdAt ?? 0) > created.after).map(toRecord);
    created.send({ fromCache: false, records: [...stale, toRecord({ ...remote.docs.get('b')!, amount: 100, updatedAt: undefined })] });
    await settle();
    expect(sync.getState().payments.find((payment) => payment.id === 'b')?.amount).toBe(99);

    remote.remove('a', T0 + 3_000);
    remote.flush();
    await settle();
    expect(ids(sync)).not.toContain('a');
    expect((store as ReturnType<typeof createMemorySyncStore>).snapshot().tombstones).toContain('a');
    // Deleted receipts never come back, even from a stale delivery.
    remote.feed('updated').send({ fromCache: false, records: [toRecord(doc('a', 'c1', '2026-11-05', T0 - 40 * DAY, { updatedAt: T0 + 2_500 }))] });
    await settle();
    expect(ids(sync)).not.toContain('a');
    sync.stop();
  });

  it('drops receipts that leave a feed result set without a deletion record (Trash purge)', async () => {
    const { remote, sync } = await synced();
    remote.add(doc('p', 'gone', TODAY, T0 + 1_000));
    remote.flush();
    await settle();
    expect(ids(sync)).toContain('p');
    remote.remove('p');
    remote.flush();
    await settle();
    expect(ids(sync)).not.toContain('p');
    sync.stop();
  });

  it('trusts only server-confirmed snapshots and bounded server times for the watermark', async () => {
    const { remote, sync, store } = await synced();
    const meta = () => (store as ReturnType<typeof createMemorySyncStore>).snapshot().meta!;
    const start = meta().watermark;
    remote.add(doc('n', 'c1', TODAY, T0 + 1_000));
    remote.flush(true);
    await settle();
    expect(ids(sync)).not.toContain('n');
    expect(sync.getState().fresh).toBe(false);
    // Only one feed confirmed: the others may still be catching up, so nothing is persisted.
    remote.feed('created').deliver(false);
    await settle();
    expect(ids(sync)).toContain('n');
    expect(meta().watermark).toBe(start);
    remote.flush();
    await settle();
    expect(meta().watermark).toBe(T0 + 1_000);
    expect(sync.getState().fresh).toBe(true);

    remote.add(doc('future', 'c1', TODAY, clock + DAY));
    remote.flush();
    await settle();
    expect(meta().watermark).toBe(clock + CLOCK_SKEW_MS);
    sync.stop();
  });

  it('keeps changes that arrive while a download is running', async () => {
    const { remote, sync } = await synced();
    remote.add(doc('k1', 'k', '2026-01-10', T0 - 300 * DAY));
    remote.hold = true;
    sync.setPlan({ since: PLAN.since, fullHistoryClientIds: ['old', 'k'] });
    await settle();
    expect(remote.fetches.at(-1)).toEqual({ kind: 'client', clientId: 'k' });
    expect(sync.getState().fresh).toBe(false);
    // Saved after the download read the server, so the download does not include it.
    remote.add(doc('k2', 'k', TODAY, T0 + 5_000));
    remote.flush();
    await settle();
    remote.release();
    await settle();
    expect(ids(sync)).toEqual(expect.arrayContaining(['k1', 'k2']));
    expect(sync.getState().fresh).toBe(true);
    sync.stop();
  });

  it('restarts the change feeds hourly so a reconnect never re-reads hours of changes', async () => {
    const { remote, sync } = await synced();
    remote.add(doc('n', 'c1', TODAY, T0 + 10 * MINUTE));
    remote.flush();
    await settle();
    const old = remote.active();
    await advance(HOUR);
    const fresh = remote.active().filter((listener) => !old.includes(listener));
    expect(fresh.map((listener) => listener.after)).toEqual(Array(3).fill(T0 + 10 * MINUTE - WATERMARK_OVERLAP_MS));
    expect(old.every((listener) => listener.active)).toBe(true);
    remote.flush();
    await settle();
    expect(old.some((listener) => listener.active)).toBe(false);
    expect(sync.getState().fresh).toBe(true);
    sync.stop();
  });

  it('does not listen to receipt deletions for collectors, who cannot read them', async () => {
    const { remote, sync } = await synced({ tombstones: false });
    expect(remote.active().map((listener) => listener.kind)).toEqual(['created', 'updated']);
    expect(sync.getState().fresh).toBe(true);
    sync.stop();
  });

  it('reports invalid documents without showing them, like the live feeds', async () => {
    const remote = new FakeRemote();
    seed(remote);
    remote.add(doc('bad', 'c1', '2026-12-01', T0 - 2 * DAY, { invalid: true }));
    const { sync } = await synced({ remote });
    expect(ids(sync)).toEqual(['a', 'b', 'c']);
    expect(sync.getState().invalid).toMatch(/^1 invalid record\(s\) excluded from this view\. Payment bad has invalid financial details\. Totals may be incomplete\.$/);
    expect(sync.getState().fresh).toBe(false);
    sync.stop();
  });
});

describe('payment cache: coverage and safety nets', () => {
  it('downloads only the missing range and clients when the plan grows', async () => {
    const { remote, sync, store } = await synced();
    remote.add(doc('o1', 'c3', '2026-10-15', T0 - 60 * DAY), doc('o2', 'older', '2026-08-01', T0 - 140 * DAY));
    const before = remote.fetches.length;
    sync.setPlan({ since: '2026-10-01', fullHistoryClientIds: ['old', 'older'] });
    await settle();
    expect(remote.fetches.slice(before)).toEqual([{ kind: 'range', from: '2026-10-01', to: '2026-11-01' }, { kind: 'client', clientId: 'older' }]);
    expect(ids(sync)).toEqual(['a', 'b', 'c', 'o1', 'o2']);
    expect((store as ReturnType<typeof createMemorySyncStore>).snapshot().meta).toMatchObject({ since: '2026-10-01', clients: ['old', 'older'] });
    expect(sync.getState().fresh).toBe(true);
    // A smaller plan is already covered: nothing is read, the view just narrows.
    sync.setPlan({ since: '2026-11-01', fullHistoryClientIds: [] });
    await settle();
    expect(remote.fetches.length).toBe(before + 2);
    expect(ids(sync)).toEqual(['a', 'b']);
    sync.stop();
  });

  it('repairs a change the feeds missed by narrowing a count mismatch down to a few days', async () => {
    const remote = new FakeRemote();
    seed(remote);
    for (let day = 1; day <= 19; day += 1) {
      for (let n = 0; n < 10; n += 1) remote.add(doc(`d${day}-${n}`, 'c1', `2026-12-${String(day).padStart(2, '0')}`, T0 - 30 * DAY));
    }
    const { sync } = await synced({ remote });
    const fetched = remote.fetches.length;
    // Written outside the app without a creation time: no feed can see it.
    remote.add(doc('missed', 'c1', '2026-12-10', null));
    await advance(3 * HOUR);
    expect(remote.fetches.slice(fetched)).toEqual([{ kind: 'range', from: '2026-12-10', to: '2026-12-12' }]);
    expect(ids(sync)).toContain('missed');
    expect(sync.getState().lastVerifiedAt).toBe(clock);
    expect(sync.getState().fresh).toBe(true);
    sync.stop();
  });

  it('drops receipts of purged clients with one count per removed client, without downloads', async () => {
    const remote = new FakeRemote();
    seed(remote);
    remote.add(doc('g1', 'c9', '2026-12-05', T0 - 10 * DAY), doc('g2', 'c9', '2026-12-06', T0 - 10 * DAY));
    const context = setup({ remote });
    context.sync.setKnownClients(['c1', 'old', 'c2']);
    context.sync.start();
    context.sync.setPlan(PLAN);
    await settle();
    remote.flush();
    await settle();
    const { sync } = context;
    const fetched = remote.fetches.length;
    remote.remove('g1');
    remote.remove('g2');
    await advance(3 * HOUR);
    expect(remote.counts).toContainEqual({ kind: 'client', clientId: 'c9' });
    expect(remote.fetches.length).toBe(fetched);
    expect(ids(sync)).toEqual(['a', 'b', 'c']);
    sync.stop();
  });

  it('downloads everything again after 7 days and forgets what left the plan', async () => {
    const { remote, sync, store } = await synced();
    sync.setPlan({ since: PLAN.since, fullHistoryClientIds: [] });
    await settle();
    const fetched = remote.fetches.length;
    await advance(7 * DAY);
    expect(remote.fetches.slice(fetched)).toEqual([{ kind: 'range', from: '2026-11-01' }]);
    const saved = (store as ReturnType<typeof createMemorySyncStore>).snapshot();
    expect(saved.records.map((record) => record.id).sort()).toEqual(['a', 'b']);
    expect(saved.meta).toMatchObject({ since: '2026-11-01', clients: [], fullSyncAt: clock });
    sync.stop();
  });

  it('reuses a full download another tab just made instead of downloading again', async () => {
    const store = createMemorySyncStore();
    const remote = new FakeRemote();
    seed(remote);
    const first = await synced({ store, remote });
    const second = await synced({ store, remote });
    // The second tab starts from the first tab's cache.
    expect(remote.fetches).toHaveLength(2);
    clock += 7 * DAY;
    remote.add(doc('n', 'c1', TODAY, clock - HOUR));
    first.sync.poke();
    await settle();
    expect(remote.fetches).toHaveLength(4);
    second.sync.poke();
    await settle();
    expect(remote.fetches).toHaveLength(4);
    expect(ids(second.sync)).toEqual(['a', 'b', 'c', 'n']);
    expect(remote.active().filter((listener) => listener.after === clock - HOUR - WATERMARK_OVERLAP_MS)).toHaveLength(6);
    first.sync.stop();
    second.sync.stop();
  });

  it('rebuilds on request: wipes the cache, downloads again, and keeps showing data meanwhile', async () => {
    const { remote, sync, store } = await synced();
    remote.remove('a', T0 + 1_000);
    remote.flush();
    await settle();
    remote.hold = true;
    const rebuilt = sync.rebuild();
    await settle();
    expect(sync.getState()).toMatchObject({ rebuilding: true, fresh: false });
    expect(ids(sync)).toEqual(['b', 'c']);
    remote.release();
    await rebuilt;
    await settle();
    expect(sync.getState().rebuilding).toBe(false);
    expect((store as ReturnType<typeof createMemorySyncStore>).snapshot().tombstones).toEqual([]);
    expect(ids(sync)).toEqual(['b', 'c']);
    remote.flush();
    await settle();
    expect(sync.getState().fresh).toBe(true);
    sync.stop();
  });

  it('retries transient errors with backoff, and waits for a retry signal on others', async () => {
    const remote = new FakeRemote();
    seed(remote);
    remote.failures.push(Object.assign(new Error('Offline.'), { code: 'unavailable' }));
    const { sync } = setup({ remote });
    sync.start();
    sync.setPlan(PLAN);
    await settle();
    expect(sync.getState()).toMatchObject({ loading: false, fresh: false, payments: [] });
    expect(sync.getState().error).toMatchObject({ code: 'unavailable' });
    await runFor(RETRY_MIN_MS);
    expect(ids(sync)).toEqual(['a', 'b', 'c']);
    expect(sync.getState().error).toBeNull();

    remote.failures.push(Object.assign(new Error('Denied.'), { code: 'permission-denied' }));
    const rebuilt = sync.rebuild();
    await expect(rebuilt).rejects.toMatchObject({ code: 'permission-denied' });
    const attempts = remote.fetches.length;
    await runFor(10 * RETRY_MIN_MS);
    expect(remote.fetches.length).toBe(attempts);
    sync.poke();
    await settle();
    expect(remote.fetches.length).toBe(attempts + 2);
    expect(sync.getState().error).toBeNull();
    sync.stop();
  });

  it('restarts the feeds after a listener fails', async () => {
    const { remote, sync } = await synced();
    const failed = remote.feed('updated');
    failed.fail(Object.assign(new Error('Busy.'), { code: 'unavailable' }));
    await settle();
    expect(remote.active()).toEqual([]);
    expect(sync.getState().fresh).toBe(false);
    await runFor(RETRY_MIN_MS);
    expect(remote.active()).toHaveLength(3);
    remote.flush();
    await settle();
    expect(sync.getState()).toMatchObject({ fresh: true, error: null });
    sync.stop();
  });
});

describe('payment cache: storage rules', () => {
  const meta = (overrides: Partial<SyncMeta> = {}): SyncMeta =>
    ({ schema: SYNC_SCHEMA, since: '2026-11-01', clients: ['old'], watermark: 10, fullSyncAt: 1, verifiedAt: 1, ...overrides });
  const record = (id: string, version: number): SyncRecord => ({ ...toRecord(doc(id, 'c1', TODAY, version)) });

  it('never replaces a newer copy, and never stores a receipt deleted for good', () => {
    const state = { records: new Map<string, SyncRecord>(), tombstones: new Set<string>(), meta: meta() };
    applyCommit(state, { put: [record('r', 5)] });
    applyCommit(state, { put: [record('r', 4)] });
    expect(state.records.get('r')?.version).toBe(5);
    applyCommit(state, { tombstones: ['r'] });
    applyCommit(state, { put: [record('r', 9)] });
    expect(state.records.has('r')).toBe(false);
  });

  it('extends coverage only by ranges that join it, and never starts a cache without a full download', () => {
    expect(mergeMeta(meta(), { coverage: [{ kind: 'range', from: '2026-10-01', to: '2026-11-01' }] })?.since).toBe('2026-10-01');
    expect(mergeMeta(meta(), { coverage: [{ kind: 'range', from: '2026-09-01', to: '2026-10-01' }] })?.since).toBe('2026-11-01');
    expect(mergeMeta(meta(), { coverage: [{ kind: 'client', clientId: 'k' }] })?.clients).toEqual(['k', 'old']);
    expect(mergeMeta(null, { coverage: [{ kind: 'client', clientId: 'k' }], verifiedAt: 5 })).toBeNull();
    expect(mergeMeta(meta(), { clear: true })).toBeNull();
    expect(mergeMeta(meta(), { watermark: 3, verifiedAt: 7 })).toMatchObject({ watermark: 10, verifiedAt: 7 });
    expect(mergeMeta(meta({ watermark: 99 }), { clear: true, coverage: [{ kind: 'set', since: '2026-12-01', clients: [] }], watermark: 20, fullSyncAt: 2, verifiedAt: 2 }))
      .toEqual(meta({ since: '2026-12-01', clients: [], watermark: 20, fullSyncAt: 2, verifiedAt: 2 }));
  });

  it('builds month check buckets and halves ranges by day', () => {
    expect(monthBuckets('2026-11-01', TODAY)).toEqual([{ kind: 'range', from: '2026-11-01', to: '2026-12-01' }, { kind: 'range', from: '2026-12-01' }]);
    expect(monthBuckets('2026-12-01', TODAY)).toEqual([{ kind: 'range', from: '2026-12-01' }]);
    expect(splitRange({ kind: 'range', from: '2026-12-01' }, TODAY)).toEqual([{ kind: 'range', from: '2026-12-01', to: '2026-12-10' }, { kind: 'range', from: '2026-12-10' }]);
    expect(splitRange({ kind: 'range', from: '2026-12-10', to: '2026-12-11' }, TODAY)).toBeNull();
    expect(splitRange({ kind: 'range', from: TODAY }, TODAY)).toBeNull();
  });
});
