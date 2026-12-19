import { beforeEach, describe, expect, it, vi } from 'vitest';
type Listener = { query: unknown; next: (snapshot: unknown) => void; fail: (error: unknown) => void };
const fake = vi.hoisted(() => ({ listeners: [] as Listener[], queries: [] as unknown[], docs: [] as unknown[], count: 0, failure: null as unknown }));
vi.mock('../config/firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => {
  class Timestamp {
    ms: number;
    constructor(ms: number) { this.ms = ms; }
    static fromMillis(ms: number) { return new Timestamp(ms); }
    toMillis() { return this.ms; }
    toDate() { return new Date(this.ms); }
  }
  const read = async <T,>(query: unknown, result: T) => {
    fake.queries.push(query);
    if (fake.failure) throw fake.failure;
    return result;
  };
  return {
    Timestamp,
    collection: (_db: unknown, name: string) => ({ collection: name }),
    where: (field: string, op: string, value: unknown) => ({ field, op, value: value instanceof Timestamp ? value.toMillis() : value }),
    query: (source: object, ...filters: unknown[]) => ({ ...source, filters }),
    getDocsFromServer: (query: unknown) => read(query, { docs: fake.docs }),
    getCountFromServer: (query: unknown) => read(query, { data: () => ({ count: fake.count }) }),
    onSnapshot: (query: unknown, _options: unknown, next: Listener['next'], fail: Listener['fail']) => {
      fake.listeners.push({ query, next, fail });
      return () => {};
    },
  };
});
import { Timestamp } from 'firebase/firestore';
import { clearQuotaFreeze, getQuotaFreeze } from '../lib/quota';
import { firestorePaymentRemote, toSyncRecord } from './payment-sync-remote';

const receipt = { clientId: 'c1', amount: 375, paymentDate: '2026-12-18', collectorId: 'u', collectorName: 'Ana', createdAt: Timestamp.fromMillis(1_000) };
const snapshot = (id: string, data: Record<string, unknown>) => ({ id, data: () => data }) as unknown as Parameters<typeof toSyncRecord>[0];
const metadata = (fromCache: boolean, hasPendingWrites = false) => ({ fromCache, hasPendingWrites });

beforeEach(() => {
  Object.assign(fake, { listeners: [], queries: [], docs: [], count: 0, failure: null });
  clearQuotaFreeze();
});

describe('payment cache Firestore access', () => {
  it('versions receipts by their latest server time and keeps invalid ones countable', () => {
    expect(toSyncRecord(snapshot('r1', receipt))).toMatchObject({ id: 'r1', version: 1_000, createdAt: 1_000, paymentDate: '2026-12-18', clientId: 'c1', payment: { id: 'r1', amount: 375 } });
    expect(toSyncRecord(snapshot('r2', { ...receipt, updatedAt: Timestamp.fromMillis(5_000) })).version).toBe(5_000);
    const invalid = toSyncRecord(snapshot('bad', { ...receipt, amount: -1 }));
    expect(invalid).toMatchObject({ id: 'bad', payment: null, paymentDate: '2026-12-18', clientId: 'c1' });
    expect(invalid.error).toContain('bad');
  });

  it('reads ranges, clients and counts with single-field queries only', async () => {
    fake.docs = [snapshot('r1', receipt)];
    fake.count = 7;
    await expect(firestorePaymentRemote.fetch({ kind: 'range', from: '2026-12-01', to: '2026-12-10' })).resolves.toMatchObject([{ id: 'r1' }]);
    await expect(firestorePaymentRemote.count({ kind: 'client', clientId: 'c1' })).resolves.toBe(7);
    await firestorePaymentRemote.fetch({ kind: 'range', from: '2026-12-10' });
    expect(fake.queries).toEqual([
      { collection: 'payments', filters: [{ field: 'paymentDate', op: '>=', value: '2026-12-01' }, { field: 'paymentDate', op: '<', value: '2026-12-10' }] },
      { collection: 'payments', filters: [{ field: 'clientId', op: '==', value: 'c1' }] },
      { collection: 'payments', filters: [{ field: 'paymentDate', op: '>=', value: '2026-12-10' }] },
    ]);
  });

  it('listens to changes after the watermark and ignores cached or pending snapshots', () => {
    const records = vi.fn();
    const deletions = vi.fn();
    firestorePaymentRemote.listen('updated', 9_000, records, vi.fn());
    firestorePaymentRemote.listenDeletions(9_000, deletions, vi.fn());
    expect(fake.listeners.map((listener) => listener.query)).toEqual([
      { collection: 'payments', filters: [{ field: 'updatedAt', op: '>', value: 9_000 }] },
      { collection: 'receiptDeletions', filters: [{ field: 'deletedAt', op: '>', value: 9_000 }] },
    ]);
    const [paymentFeed, deletionFeed] = fake.listeners;
    paymentFeed.next({ metadata: metadata(true), docs: [snapshot('r1', receipt)] });
    paymentFeed.next({ metadata: metadata(false, true), docs: [snapshot('r1', receipt)] });
    paymentFeed.next({ metadata: metadata(false), docs: [snapshot('r1', receipt)] });
    expect(records.mock.calls.map(([value]) => [value.fromCache, value.records.length])).toEqual([[true, 0], [true, 0], [false, 1]]);
    deletionFeed.next({ metadata: metadata(false), docs: [snapshot('gone', { deletedAt: Timestamp.fromMillis(9_500) })] });
    expect(deletions).toHaveBeenCalledWith({ fromCache: false, deletions: [{ id: 'gone', deletedAt: 9_500 }] });
  });

  it('freezes the workspace when a read hits the used-up free tier', async () => {
    fake.failure = Object.assign(new Error('Quota exceeded.'), { code: 'resource-exhausted' });
    await expect(firestorePaymentRemote.count({ kind: 'range', from: '2026-12-01' })).rejects.toMatchObject({ code: 'resource-exhausted' });
    expect(getQuotaFreeze()).not.toBeNull();
    clearQuotaFreeze();
    const fail = vi.fn();
    firestorePaymentRemote.listen('created', 0, vi.fn(), fail);
    fake.listeners[0].fail(Object.assign(new Error('Quota exceeded.'), { code: 'resource-exhausted' }));
    expect(fail).toHaveBeenCalledOnce();
    expect(getQuotaFreeze()).not.toBeNull();
  });
});
