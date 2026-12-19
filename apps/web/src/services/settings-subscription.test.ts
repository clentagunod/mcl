import { beforeEach, describe, expect, it, vi } from 'vitest';
type Snapshot = { metadata: { fromCache: boolean; hasPendingWrites: boolean }; docs: { id: string; data: () => Record<string, unknown> }[] };
const fake = vi.hoisted(() => ({ feeds: new Map<string, { next: (snapshot: Snapshot) => void; error: (error: unknown) => void; options: unknown; stop: ReturnType<typeof vi.fn> }>() }));
vi.mock('../config/firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, ...parts: string[]) => parts.join('/'),
  doc: vi.fn(), runTransaction: vi.fn(), serverTimestamp: vi.fn(),
  onSnapshot: (path: string, options: unknown, next: (snapshot: Snapshot) => void, error: (error: unknown) => void) => {
    const stop = vi.fn(); fake.feeds.set(path, { next, error, options, stop }); return stop;
  },
}));
import { clearQuotaFreeze, getQuotaFreeze } from '../lib/quota';
import { subscribeSettings } from './settings';

const snapshot = (expensesEnabled: boolean, fromCache = false, hasPendingWrites = false): Snapshot => ({
  metadata: { fromCache, hasPendingWrites },
  docs: [{ id: 'accountingPolicy', data: () => ({ expensesEnabled, paymentAllocation: 'principalFirst' }) }],
});
beforeEach(() => { fake.feeds.clear(); clearQuotaFreeze(); });

describe('server-confirmed feature settings', () => {
  it('loads and updates the daily summary filter from the shared Printables document', () => {
    const onData = vi.fn(); const onError = vi.fn(); const stop = subscribeSettings(onData, onError);
    fake.feeds.get('settings/Configurations/elements')!.next(snapshot(false));
    const printables = fake.feeds.get('settings/Printables/elements')!;
    printables.next({ metadata: { fromCache: false, hasPendingWrites: false }, docs: [] });
    expect(onData).toHaveBeenLastCalledWith(expect.objectContaining({ summary: { onlyClientsWithPayments: true } }));
    for (const onlyClientsWithPayments of [false, true]) {
      printables.next({ metadata: { fromCache: false, hasPendingWrites: false }, docs: [{ id: 'summaryTemplate', data: () => ({ onlyClientsWithPayments }) }] });
      expect(onData).toHaveBeenLastCalledWith(expect.objectContaining({ summary: { onlyClientsWithPayments } }));
    }
    expect(onError).not.toHaveBeenCalled(); stop();
  });
  it('does not enable expense feeds from cached settings or uncommitted local policy writes', () => {
    const onData = vi.fn(); const onError = vi.fn(); const stop = subscribeSettings(onData, onError);
    const configurations = fake.feeds.get('settings/Configurations/elements')!;
    const printables = fake.feeds.get('settings/Printables/elements')!;
    expect(configurations.options).toEqual({ includeMetadataChanges: true });
    configurations.next(snapshot(true, true));
    printables.next({ metadata: { fromCache: false, hasPendingWrites: false }, docs: [] });
    expect(onData).not.toHaveBeenCalled();
    configurations.next(snapshot(false));
    expect(onData).toHaveBeenLastCalledWith(expect.objectContaining({ accounting: { expensesEnabled: false, paymentAllocation: 'principalFirst' } }));
    onData.mockClear();
    configurations.next(snapshot(true, false, true));
    expect(onData).not.toHaveBeenCalled();
    configurations.next(snapshot(true));
    expect(onData).toHaveBeenCalledOnce();
    expect(onData).toHaveBeenLastCalledWith(expect.objectContaining({ accounting: { expensesEnabled: true, paymentAllocation: 'principalFirst' } }));
    expect(onError).not.toHaveBeenCalled();
    stop(); expect(configurations.stop).toHaveBeenCalledOnce(); expect(printables.stop).toHaveBeenCalledOnce();
  });
  it('reports only settings documents that do not exist, so setup runs only when needed', () => {
    const onData = vi.fn(); const onMissing = vi.fn(); const stop = subscribeSettings(onData, vi.fn(), onMissing);
    const configurations = fake.feeds.get('settings/Configurations/elements')!;
    const printables = fake.feeds.get('settings/Printables/elements')!;
    // Cached previews never trigger setup.
    configurations.next(snapshot(false, true));
    printables.next({ metadata: { fromCache: true, hasPendingWrites: false }, docs: [] });
    expect(onMissing).not.toHaveBeenCalled();
    configurations.next(snapshot(false));
    printables.next({ metadata: { fromCache: false, hasPendingWrites: false }, docs: [] });
    expect(onData).toHaveBeenCalledOnce();
    expect(onMissing).toHaveBeenCalledOnce();
    expect(onMissing.mock.calls[0][0]).toEqual(['identifiers', 'consolidationMetrics', 'general', 'index', 'promissory', 'studio', 'summary', 'payments', 'trash', 'schedule']);
    onMissing.mockClear();
    const present = (names: string[]) => names.map((id) => ({ id, data: () => ({}) }));
    configurations.next({ metadata: { fromCache: false, hasPendingWrites: false }, docs: present(['identifierPolicy', 'consolidationMetrics', 'accountingPolicy', 'general', 'paymentPolicy', 'trashPolicy', 'loanSchedule']) });
    // The Printables documents are still missing according to the last server snapshot.
    expect(onMissing).toHaveBeenLastCalledWith(['index', 'promissory', 'studio', 'summary']);
    onMissing.mockClear();
    printables.next({ metadata: { fromCache: false, hasPendingWrites: false }, docs: present(['indexTemplate', 'promissoryTemplate', 'studio', 'summaryTemplate']) });
    expect(onData).toHaveBeenCalledTimes(3);
    expect(onMissing).not.toHaveBeenCalled();
    stop();
  });
  it('freezes the workspace when the free tier is used up', () => {
    const onError = vi.fn(); const stop = subscribeSettings(vi.fn(), onError);
    const quota = Object.assign(new Error('Quota exceeded.'), { code: 'resource-exhausted' });
    fake.feeds.get('settings/Configurations/elements')!.error(quota);
    expect(onError).toHaveBeenCalledWith(quota);
    expect(getQuotaFreeze()).not.toBeNull();
    stop();
  });
  it('does not freeze on other listener errors', () => {
    const onError = vi.fn(); const stop = subscribeSettings(vi.fn(), onError);
    fake.feeds.get('settings/Printables/elements')!.error(Object.assign(new Error('Denied.'), { code: 'permission-denied' }));
    expect(onError).toHaveBeenCalledOnce();
    expect(getQuotaFreeze()).toBeNull();
    stop();
  });
});
