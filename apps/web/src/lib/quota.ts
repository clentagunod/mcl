/**
 * Free-tier (Spark plan) quota handling.
 *
 * Firestore answers `resource-exhausted` once a daily quota is used up. Instead of
 * scattering that error across pages (or signing the user out), the workspace freezes
 * behind one notice until the quota resets at midnight Pacific Time. The freeze is
 * shared by every tab of this browser and survives reloads, so reloading cannot start
 * another burst of failing requests.
 *
 * This module only records the freeze. Rendering the notice and pausing Firestore is up
 * to each app shell (the website uses components/QuotaFreeze.tsx).
 */

/** Firestore resets daily quotas at midnight in this time zone. */
export const QUOTA_RESET_TIME_ZONE = 'America/Los_Angeles';
/** The lending business works in Philippine time. */
export const BUSINESS_TIME_ZONE = 'Asia/Manila';
const STORAGE_KEY = 'mcl.quotaFreeze';
/** A reset is at most ~25 hours away; anything later comes from a clock change or tampering. */
const MAX_FREEZE_MS = 26 * 3_600_000;

export interface QuotaFreeze {
  /** When the quota error was first seen (ms since epoch). */
  since: number;
  /** When the daily quota resets: the next midnight Pacific Time (ms since epoch). */
  resetAt: number;
}

type FreezeStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function isQuotaExceededError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'resource-exhausted';
}

function zonedParts(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value);
  return { year: value('year'), month: value('month'), day: value('day'), hour: value('hour') % 24, minute: value('minute'), second: value('second') };
}

/** Offset of `timeZone` from UTC at the instant `ms` (negative west of Greenwich). */
function zoneOffset(ms: number, timeZone: string): number {
  const p = zonedParts(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** The next midnight Pacific Time after `now`, daylight-saving aware. */
export function nextQuotaReset(now: number): number {
  const p = zonedParts(now, QUOTA_RESET_TIME_ZONE);
  // Wall-clock midnight of the next Pacific calendar day, written as if it were UTC.
  const midnight = Date.UTC(p.year, p.month - 1, p.day + 1);
  const estimate = midnight - zoneOffset(now, QUOTA_RESET_TIME_ZONE);
  // Re-read the offset at the estimate in case daylight saving changes before midnight.
  return midnight - zoneOffset(estimate, QUOTA_RESET_TIME_ZONE);
}

/** "Sat, Dec 20, 4:00 PM" in Philippine time. */
export function formatQuotaReset(resetAt: number): string {
  return new Intl.DateTimeFormat('en-PH', {
    timeZone: BUSINESS_TIME_ZONE, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(resetAt);
}

/** "3 h 12 min", "45 min" or "less than a minute". */
export function formatTimeRemaining(ms: number): string {
  if (ms < 60_000) return 'less than a minute';
  const minutes = Math.ceil(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  if (!hours) return `${minutes} min`;
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/** A stored freeze, or null when it is missing, malformed, implausible or already over. */
export function parseQuotaFreeze(raw: string | null, now: number): QuotaFreeze | null {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    if (!value || typeof value !== 'object') return null;
    const { since, resetAt } = value as Record<string, unknown>;
    if (typeof since !== 'number' || typeof resetAt !== 'number' || !Number.isFinite(since) || !Number.isFinite(resetAt)) return null;
    if (now >= resetAt || resetAt - now > MAX_FREEZE_MS) return null;
    return { since, resetAt };
  } catch {
    return null;
  }
}

function browserStorage(): FreezeStorage | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; } catch { return undefined; }
}

// One stable snapshot object, replaced only when the freeze actually changes, so React's
// useSyncExternalStore can compare it by identity.
let snapshot: QuotaFreeze | null = null;
let loaded = false;
const listeners = new Set<() => void>();

function publish(next: QuotaFreeze | null): void {
  const changed = next?.since !== snapshot?.since || next?.resetAt !== snapshot?.resetAt;
  loaded = true;
  if (!changed) return;
  snapshot = next;
  listeners.forEach((listener) => listener());
}

/** Re-read the shared freeze (another tab may have set or cleared it). */
function refresh(now = Date.now()): void {
  const storage = browserStorage();
  if (storage) {
    try { publish(parseQuotaFreeze(storage.getItem(STORAGE_KEY), now)); return; } catch { /* fall back to memory */ }
  }
  publish(snapshot && now < snapshot.resetAt ? snapshot : null);
}

/** The active freeze, or null. Stable between changes. */
export function getQuotaFreeze(): QuotaFreeze | null {
  if (!loaded) refresh();
  return snapshot;
}

/** Freeze every tab until the next reset. An existing freeze is kept, never extended. */
export function markQuotaExceeded(now = Date.now()): QuotaFreeze {
  refresh(now);
  if (snapshot) return snapshot;
  const freeze = { since: now, resetAt: nextQuotaReset(now) };
  try { browserStorage()?.setItem(STORAGE_KEY, JSON.stringify(freeze)); } catch { /* memory still freezes this tab */ }
  publish(freeze);
  return freeze;
}

/** Records a freeze when `error` is a quota error. Returns whether it was one. */
export function reportQuotaError(error: unknown): boolean {
  if (!isQuotaExceededError(error)) return false;
  markQuotaExceeded();
  return true;
}

export function clearQuotaFreeze(): void {
  try { browserStorage()?.removeItem(STORAGE_KEY); } catch { /* nothing stored */ }
  publish(null);
}

/** Clears the freeze once its reset time has passed. */
export function expireQuotaFreeze(now = Date.now()): void {
  if (getQuotaFreeze() && now >= snapshot!.resetAt) clearQuotaFreeze();
}

/** Notified when this tab or another tab changes the freeze. */
export function subscribeQuotaFreeze(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => { if (event.key === null || event.key === STORAGE_KEY) refresh(); };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}
