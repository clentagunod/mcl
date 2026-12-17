import { describe, expect, it } from 'vitest';
import { isTrashCleanupDue, markTrashCleanupDone, TRASH_CLEANUP_INTERVAL_MS } from './cleanup-schedule';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = { ...initial };
  return { getItem: (key: string) => values[key] ?? null, setItem: (key: string, value: string) => { values[key] = value; } };
}

describe('shared trash cleanup schedule', () => {
  it('runs when no tab has cleaned yet', () => {
    expect(isTrashCleanupDue(memoryStorage(), 7, 1_000)).toBe(true);
  });

  it('skips while another tab succeeded within the interval, then runs again', () => {
    const storage = memoryStorage();
    markTrashCleanupDone(storage, 7, 1_000);
    expect(isTrashCleanupDue(storage, 7, 1_000 + TRASH_CLEANUP_INTERVAL_MS - 1)).toBe(false);
    expect(isTrashCleanupDue(storage, 7, 1_000 + TRASH_CLEANUP_INTERVAL_MS)).toBe(true);
  });

  it('runs immediately when the retention policy changes', () => {
    const storage = memoryStorage();
    markTrashCleanupDone(storage, 7, 1_000);
    expect(isTrashCleanupDue(storage, 3, 1_001)).toBe(true);
  });

  it('runs when the stored time is in the future (clock moved back)', () => {
    const storage = memoryStorage();
    markTrashCleanupDone(storage, 7, 10_000);
    expect(isTrashCleanupDue(storage, 7, 5_000)).toBe(true);
  });

  it.each(['{', '[]', '"x"', '{"at":"soon","days":7}'])('never blocks cleanup on malformed storage: %s', raw => {
    expect(isTrashCleanupDue(memoryStorage({ 'mcl.trashCleanup.lastSuccess': raw }), 7, 1_000)).toBe(true);
  });

  it('never blocks cleanup when storage is missing or throws', () => {
    expect(isTrashCleanupDue(undefined, 7)).toBe(true);
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(isTrashCleanupDue(broken, 7)).toBe(true);
    expect(() => markTrashCleanupDone(broken, 7)).not.toThrow();
  });
});
