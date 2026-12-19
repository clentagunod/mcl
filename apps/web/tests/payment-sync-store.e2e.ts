import { expect, test, type Page } from '@playwright/test';

// The payment cache's IndexedDB layer in a real browser (src/services/payment-sync-store.ts).
// Synthetic records only; Firebase is never loaded on this page.
const FIXTURE = '/tests/fixtures/payment-sync-store.html';
const DB = 'mcl-payment-sync-e2e';

async function open(page: Page) {
  await page.route(/https:\/\//, route => route.abort());
  await page.goto(FIXTURE);
  await expect(page.locator('body[data-ready="true"]')).toBeAttached();
}

test.beforeEach(async ({ page }) => { await open(page); });

test('keeps the cache across reloads and never lets an older or deleted receipt win', async ({ page }) => {
  await page.evaluate(async (name) => {
    const record = (id: string, version: number, paymentDate = '2026-12-18') => ({
      id, version, createdAt: version, paymentDate, clientId: 'c1',
      payment: { id, clientId: 'c1', amount: version, paymentDate, collectorId: 'u', collectorName: 'Ana', notes: '', createdAt: new Date(version) },
    });
    const store = window.createSyncStore(name);
    await store.commit({ clear: true, put: [record('a', 10), record('b', 10)], coverage: [{ kind: 'set', since: '2026-11-01', clients: ['old'] }], watermark: 50, fullSyncAt: 5, verifiedAt: 5 });
    await store.commit({ put: [record('a', 9), record('b', 11)] });
    await store.commit({ tombstones: ['a'] });
    await store.commit({ put: [record('a', 99)] });
    await store.commit({
      coverage: [{ kind: 'range', from: '2026-10-01', to: '2026-11-01' }, { kind: 'range', from: '2026-08-01', to: '2026-09-01' }],
      watermark: 40, verifiedAt: 8,
    });
  }, DB);
  await page.reload();
  await expect(page.locator('body[data-ready="true"]')).toBeAttached();
  const saved = await page.evaluate(async (name) => {
    const snapshot = await window.createSyncStore(name).load();
    return {
      records: snapshot.records.map((record) => [record.id, record.version, record.payment?.createdAt instanceof Date]),
      tombstones: snapshot.tombstones,
      meta: snapshot.meta,
    };
  }, DB);
  expect(saved).toEqual({
    records: [['b', 11, true]],
    tombstones: ['a'],
    // The joining range extends coverage; the one with a gap does not. Times never move back.
    meta: { schema: 1, since: '2026-10-01', clients: ['old'], watermark: 50, fullSyncAt: 5, verifiedAt: 8 },
  });
});

test('a rebuild wipes everything, and a late write cannot claim coverage without a full download', async ({ page }) => {
  const saved = await page.evaluate(async (name) => {
    const record = (id: string) => ({ id, version: 1, createdAt: 1, paymentDate: '2026-12-18', clientId: 'k', payment: null, error: 'Invalid.' });
    const store = window.createSyncStore(name);
    await store.commit({ clear: true, put: [record('a')], tombstones: ['gone'], coverage: [{ kind: 'set', since: '2026-11-01', clients: [] }], watermark: 50, fullSyncAt: 5, verifiedAt: 5 });
    await store.commit({ clear: true });
    await store.commit({ put: [record('late')], coverage: [{ kind: 'client', clientId: 'k' }], verifiedAt: 9 });
    const snapshot = await store.load();
    return { records: snapshot.records.map((item) => item.id), tombstones: snapshot.tombstones, meta: snapshot.meta };
  }, DB);
  expect(saved).toEqual({ records: ['late'], tombstones: [], meta: null });
});

test('every tab of the browser shares one cache', async ({ page, context }) => {
  await page.evaluate(async (name) => {
    const store = window.createSyncStore(name);
    await store.commit({ clear: true, put: [{ id: 'shared', version: 1, createdAt: 1, paymentDate: '2026-12-18', clientId: 'c1', payment: null }], coverage: [{ kind: 'set', since: '2026-11-01', clients: [] }], watermark: 50, fullSyncAt: 5, verifiedAt: 5 });
  }, DB);
  const other = await context.newPage();
  await open(other);
  expect(await other.evaluate(async (name) => (await window.createSyncStore(name).load()).records.map((record) => record.id), DB)).toEqual(['shared']);
});

test('works from memory when IndexedDB is unavailable', async ({ page }) => {
  const ids = await page.evaluate(async () => {
    const store = window.createSyncStore('unused', null as unknown as IDBFactory);
    await store.commit({ clear: true, put: [{ id: 'memory', version: 1, createdAt: 1, paymentDate: '2026-12-18', clientId: 'c1', payment: null }], coverage: [{ kind: 'set', since: '2026-11-01', clients: [] }], watermark: 50, fullSyncAt: 5, verifiedAt: 5 });
    return (await store.load()).records.map((record) => record.id);
  });
  expect(ids).toEqual(['memory']);
  expect(await page.evaluate(() => indexedDB.databases().then((list) => list.map((item) => item.name)))).not.toContain('unused');
});
