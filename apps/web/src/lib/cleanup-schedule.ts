/**
 * Shares the "last successful trash cleanup" across every open tab of this browser.
 *
 * Why: each cleanup pass costs at least 3 Firestore reads even when the trash is empty
 * (an empty query is still billed as one read). Trash expiry is measured in days, so a
 * pass every few minutes from a single tab is plenty; running one per tab per minute
 * only burned reads.
 */
export const TRASH_CLEANUP_INTERVAL_MS = 15 * 60_000;
const STORAGE_KEY = 'mcl.trashCleanup.lastSuccess';

type CleanupStorage = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * True when a cleanup pass should run now: no tab has succeeded within the interval
 * under the same retention policy. A policy change always triggers a fresh pass.
 * Unreadable storage never blocks cleanup.
 */
export function isTrashCleanupDue(storage: CleanupStorage | undefined, autoDeleteDays: number, now = Date.now()): boolean {
  try {
    const last: unknown = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null');
    if (!last || typeof last !== 'object') return true;
    const { at, days } = last as { at?: unknown; days?: unknown };
    if (typeof at !== 'number' || days !== autoDeleteDays) return true;
    // A future timestamp (clock moved back) must not suppress cleanup indefinitely.
    return now < at || now - at >= TRASH_CLEANUP_INTERVAL_MS;
  } catch {
    return true;
  }
}

/** Record a successful pass. Failures are not recorded, so the next tick in any tab retries. */
export function markTrashCleanupDone(storage: CleanupStorage | undefined, autoDeleteDays: number, now = Date.now()): void {
  try { storage?.setItem(STORAGE_KEY, JSON.stringify({ at: now, days: autoDeleteDays })); } catch { /* storage unavailable: cleanup still works, just unthrottled */ }
}
