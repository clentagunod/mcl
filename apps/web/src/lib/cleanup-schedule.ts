/**
 * Shares the "last successful trash cleanup" across every open tab of this browser.
 *
 * Why: each cleanup pass costs Firestore reads even when the trash is empty (an empty
 * query is still billed as one read). Trash expiry is measured in days (3, 7 or 30), so
 * one pass every few hours per browser is plenty; frequent passes only burned reads.
 */
export const TRASH_CLEANUP_INTERVAL_MS = 6 * 60 * 60_000;
/**
 * How often each tab asks whether a pass is due. A check only reads localStorage, never
 * Firestore, so it can be frequent: whichever tab checks first after the interval runs
 * the pass, even when the tab that ran the previous one has since been closed.
 */
export const TRASH_CLEANUP_CHECK_MS = 15 * 60_000;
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
