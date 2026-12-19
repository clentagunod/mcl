import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSubscription } from '../hooks/useSubscription';
import { useToday } from '../hooks/useToday';
import { buildClientRows } from '../lib/loan';
import { completeClientRecords, subscribeClients } from '../services/clients';
import { subscribeCollectors } from '../services/collectors';
import { subscribeHolidays } from '../services/holidays';
import { useSyncedPayments } from '../hooks/useSyncedPayments';
import { planPaymentScope } from '../lib/payment-scope';
import { DataContext, type DataContextValue } from './DataContext';
import { useSettings } from './SettingsContext';
import { describeError } from '../lib/errors';

/**
 * Opens the live Firestore feeds ONCE for the whole signed-in session and shares them with
 * every page. Opening them per page would pay for the same reads again on each navigation.
 */
export function DataProvider({ children }: { children: ReactNode }) {
  const clients = useSubscription(subscribeClients);
  const collectors = useSubscription(subscribeCollectors);
  const holidays = useSubscription(subscribeHolidays);
  const today = useToday();
  // Payments are scoped by the clients' current loans, so wait for the client list
  // rather than opening a provisional query that would be billed twice.
  const paymentPlan = useMemo(() => (clients.loading ? null : planPaymentScope(clients.data, today)), [clients.loading, clients.data, today]);
  const clientIds = useMemo(() => clients.data.map((client) => client.id), [clients.data]);
  // Served from this device's cache; only changes are read (see lib/payment-sync.ts).
  const payments = useSyncedPayments(paymentPlan, { knownClientIds: clientIds });
  const settingsState = useSettings();
  const completed = useRef(false);
  const [completionError, setCompletionError] = useState<string | null>(null);

  useEffect(() => {
    if (!clients.fresh || clients.loading || clients.error || settingsState.loading || settingsState.error || completed.current) return;
    completed.current = true;
    void completeClientRecords(clients.data).catch((error) => setCompletionError(`Client record update: ${describeError(error)} Retry in Settings.`));
  }, [clients, settingsState]);

  useEffect(() => {
    if (clients.data.every((client) => client.clientNumber && client.transactionNumber && client.dailyAmount)) setCompletionError(null);
  }, [clients.data]);

  const holidayDates = useMemo(() => new Set(holidays.data.map((holiday) => holiday.date)), [holidays.data]);
  // Recycled clients retain their ledger for restoration, but leave active reports.
  const activePayments = useMemo(() => {
    const ids = new Set(clients.data.map(client => client.id));
    return payments.data.filter(payment => ids.has(payment.clientId));
  }, [clients.data, payments.data]);

  const rows = useMemo(
    () => buildClientRows(clients.data, payments.data, holidayDates, today, settingsState.settings.schedule.skipSundays),
    [clients.data, payments.data, holidayDates, today, settingsState.settings.schedule.skipSundays],
  );

  const value = useMemo<DataContextValue>(
    () => ({
      clients: clients.data,
      payments: activePayments,
      paymentsSince: paymentPlan?.since,
      collectors: collectors.data,
      holidays: holidays.data,
      rows,
      today,
      loading: clients.loading || payments.loading || collectors.loading || holidays.loading || settingsState.loading,
      error: clients.error ?? payments.error ?? collectors.error ?? holidays.error ?? settingsState.error ?? completionError
        ?? (clients.fresh && payments.fresh && collectors.fresh && holidays.fresh ? null : 'Displayed records are awaiting server confirmation. Payment entry and renewals require confirmed live data.'),
      paymentCache: {
        lastFullSyncAt: payments.lastFullSyncAt,
        lastVerifiedAt: payments.lastVerifiedAt,
        rebuilding: payments.rebuilding,
        rebuild: payments.rebuild,
      },
    }),
    [clients, payments, activePayments, paymentPlan, collectors, holidays, rows, today, completionError, settingsState.loading, settingsState.error],
  );

  return <DataContext.Provider value={value}>{children}</DataContext.Provider>;
}
