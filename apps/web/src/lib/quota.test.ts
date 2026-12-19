import { afterEach, describe, expect, it, vi } from 'vitest';
import { FirebaseError } from 'firebase/app';
import { formatQuotaReset, formatTimeRemaining, isQuotaExceededError, nextQuotaReset, parseQuotaFreeze } from './quota';

const at = (iso: string) => Date.parse(iso);

describe('quota error detection', () => {
  it('recognizes only Firestore resource-exhausted errors', () => {
    expect(isQuotaExceededError(new FirebaseError('resource-exhausted', 'Quota exceeded.'))).toBe(true);
    expect(isQuotaExceededError({ code: 'resource-exhausted' })).toBe(true);
    expect(isQuotaExceededError(new FirebaseError('permission-denied', 'denied'))).toBe(false);
    expect(isQuotaExceededError(new Error('Quota exceeded.'))).toBe(false);
    expect(isQuotaExceededError(null)).toBe(false);
    expect(isQuotaExceededError('resource-exhausted')).toBe(false);
  });
});

describe('daily quota reset (midnight Pacific Time)', () => {
  it.each([
    ['standard time, evening before', '2026-12-19T03:00:00Z', '2026-12-19T08:00:00Z'],
    ['standard time, just after midnight', '2026-12-19T10:00:00Z', '2026-12-20T08:00:00Z'],
    ['exactly at midnight waits a full day', '2026-12-19T08:00:00Z', '2026-12-20T08:00:00Z'],
    ['daylight time', '2026-07-01T12:00:00Z', '2026-07-02T07:00:00Z'],
    ['day before daylight saving starts', '2026-03-07T20:00:00Z', '2026-03-08T08:00:00Z'],
    ['day daylight saving starts', '2026-03-08T12:00:00Z', '2026-03-09T07:00:00Z'],
    ['day before daylight saving ends', '2026-10-31T20:00:00Z', '2026-11-01T07:00:00Z'],
    ['day daylight saving ends', '2026-11-01T12:00:00Z', '2026-11-02T08:00:00Z'],
  ])('%s', (_label, now, reset) => {
    expect(new Date(nextQuotaReset(at(now))).toISOString()).toBe(new Date(at(reset)).toISOString());
  });

  it('shows the reset in Philippine time: 4 PM in winter, 3 PM in summer', () => {
    expect(formatQuotaReset(at('2026-12-19T08:00:00Z'))).toMatch(/Dec 19.*4:00\sPM/);
    expect(formatQuotaReset(at('2026-07-02T07:00:00Z'))).toMatch(/Jul 2.*3:00\sPM/);
  });

  it('describes the remaining time', () => {
    expect(formatTimeRemaining(30_000)).toBe('less than a minute');
    expect(formatTimeRemaining(60_000)).toBe('1 min');
    expect(formatTimeRemaining(44 * 60_000 + 1)).toBe('45 min');
    expect(formatTimeRemaining((3 * 60 + 12) * 60_000)).toBe('3 h 12 min');
    expect(formatTimeRemaining(60 * 60_000)).toBe('1 h');
  });
});

describe('stored freeze parsing', () => {
  const now = at('2026-12-19T03:00:00Z');
  const resetAt = at('2026-12-19T08:00:00Z');
  it('accepts an active freeze and rejects expired, malformed or implausible values', () => {
    expect(parseQuotaFreeze(JSON.stringify({ since: now, resetAt }), now)).toEqual({ since: now, resetAt });
    expect(parseQuotaFreeze(JSON.stringify({ since: now, resetAt }), resetAt)).toBeNull();
    expect(parseQuotaFreeze(JSON.stringify({ since: now, resetAt: now + 27 * 3_600_000 }), now)).toBeNull();
    expect(parseQuotaFreeze(JSON.stringify({ since: 'x', resetAt }), now)).toBeNull();
    expect(parseQuotaFreeze('{not json', now)).toBeNull();
    expect(parseQuotaFreeze(null, now)).toBeNull();
  });
});

describe('freeze shared by every tab', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

  function stubBrowser() {
    const values = new Map<string, string>();
    const handlers = new Set<(event: { key: string | null }) => void>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value); },
        removeItem: (key: string) => { values.delete(key); },
      },
      addEventListener: (_type: string, handler: (event: { key: string | null }) => void) => handlers.add(handler),
      removeEventListener: (_type: string, handler: (event: { key: string | null }) => void) => handlers.delete(handler),
    });
    return { values, otherTab: (key: string | null) => handlers.forEach((handler) => handler({ key })) };
  }

  it('freezes once until the reset, keeps a stable snapshot and survives a reload', async () => {
    const browser = stubBrowser();
    const quota = await import('./quota');
    const listener = vi.fn();
    const stop = quota.subscribeQuotaFreeze(listener);
    const now = Date.now();
    expect(quota.reportQuotaError(new FirebaseError('permission-denied', 'denied'))).toBe(false);
    expect(quota.getQuotaFreeze()).toBeNull();
    expect(quota.reportQuotaError(new FirebaseError('resource-exhausted', 'Quota exceeded.'))).toBe(true);
    const freeze = quota.getQuotaFreeze();
    expect(freeze?.resetAt).toBe(nextQuotaReset(freeze!.since));
    expect(freeze!.since).toBeGreaterThanOrEqual(now);
    expect(quota.getQuotaFreeze()).toBe(freeze);
    quota.markQuotaExceeded(now + 60_000);
    expect(quota.getQuotaFreeze()).toBe(freeze);
    expect(listener).toHaveBeenCalledOnce();
    expect(JSON.parse(browser.values.get('mcl.quotaFreeze')!)).toEqual(freeze);
    stop();

    vi.resetModules();
    const reloaded = await import('./quota');
    expect(reloaded.getQuotaFreeze()).toEqual(freeze);
    reloaded.clearQuotaFreeze();
    expect(reloaded.getQuotaFreeze()).toBeNull();
    expect(browser.values.has('mcl.quotaFreeze')).toBe(false);
  });

  it('follows freezes and recoveries from other tabs, and expires at the reset', async () => {
    const browser = stubBrowser();
    const quota = await import('./quota');
    const listener = vi.fn();
    quota.subscribeQuotaFreeze(listener);
    const since = Date.now();
    const resetAt = since + 3_600_000;
    browser.values.set('mcl.quotaFreeze', JSON.stringify({ since, resetAt }));
    browser.otherTab('mcl.quotaFreeze');
    expect(quota.getQuotaFreeze()).toEqual({ since, resetAt });
    expect(listener).toHaveBeenCalledOnce();
    browser.otherTab('unrelated');
    expect(listener).toHaveBeenCalledOnce();
    quota.expireQuotaFreeze(resetAt - 1);
    expect(quota.getQuotaFreeze()).not.toBeNull();
    quota.expireQuotaFreeze(resetAt);
    expect(quota.getQuotaFreeze()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('still freezes this tab when storage is unavailable', async () => {
    const quota = await import('./quota');
    quota.markQuotaExceeded();
    expect(quota.getQuotaFreeze()).not.toBeNull();
    quota.clearQuotaFreeze();
    expect(quota.getQuotaFreeze()).toBeNull();
  });
});
