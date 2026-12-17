import type { Client } from '../types';
import { addDays, monthKey, type ISODate } from './dates';

/**
 * Which payments the workspace keeps live, instead of the whole `payments` collection.
 *
 * Every current-loan receipt is dated on/after its client's approval date (enforced by
 * `validCycleReceipt` in firestore.rules), so one date-range query starting at the
 * oldest current approval date returns every current-loan receipt. The range also
 * always covers the recent window used by date-based views (collected today / this
 * month, the 30-day trend, collector activity, recent payments), which count receipts
 * from every loan cycle.
 *
 * A few very old loans (e.g. long-overdue clients) must not drag the range back years,
 * so at most MAX_FULL_HISTORY_CLIENTS of the oldest loans are loaded per client instead.
 */
export const RECENT_WINDOW_DAYS = 30;
export const MAX_FULL_HISTORY_CLIENTS = 25;

/**
 * A slice of the payments collection to keep live:
 * - `since`: every receipt dated on/after the day (current loans plus the recent window);
 * - `clientId`: every receipt of one client (long-running loans older than `since`);
 * - `date`: every receipt dated that day (a Daily Summary for an older date).
 */
export type PaymentScope = { since: ISODate } | { clientId: string } | { date: ISODate };

export function paymentScopeKey(scope: PaymentScope): string {
  return 'since' in scope ? `since:${scope.since}` : 'clientId' in scope ? `client:${scope.clientId}` : `date:${scope.date}`;
}

/** The scopes that keep a plan's payments live. */
export function planScopes(plan: PaymentScopePlan): PaymentScope[] {
  return [{ since: plan.since }, ...plan.fullHistoryClientIds.map((clientId) => ({ clientId }))];
}

export interface PaymentScopePlan {
  /** Every payment dated on/after this day is live. */
  since: ISODate;
  /** Clients whose current loan began before `since`; their payments are loaded per client. */
  fullHistoryClientIds: string[];
}

/** Rounded to a month start so the query only changes about once a month (each change re-reads the range). */
const monthStart = (iso: ISODate): ISODate => `${monthKey(iso)}-01`;

export function planPaymentScope(clients: readonly Pick<Client, 'id' | 'approvalDate'>[], today: ISODate, maxFullHistory = MAX_FULL_HISTORY_CLIENTS): PaymentScopePlan {
  const recentStart = monthStart(addDays(today, -RECENT_WINDOW_DAYS));
  const approvals = clients.map((client) => client.approvalDate).sort();
  // Clients strictly older than the month of the (max+1)-th oldest loan number at most `max`.
  const anchor = approvals.length > maxFullHistory ? approvals[maxFullHistory] : approvals[0];
  const since = anchor && monthStart(anchor) < recentStart ? monthStart(anchor) : recentStart;
  return {
    since,
    fullHistoryClientIds: clients.filter((client) => client.approvalDate < since).map((client) => client.id).sort(),
  };
}
