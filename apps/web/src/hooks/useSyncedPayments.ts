import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { describeError } from '../lib/errors';
import { PaymentSync, type PaymentSyncState, type SyncStore } from '../lib/payment-sync';
import type { PaymentScopePlan } from '../lib/payment-scope';
import { firestorePaymentRemote } from '../services/payment-sync-remote';
import { paymentSyncStore } from '../services/payment-sync-store';
import type { Payment } from '../types';

export interface SyncedPaymentsState {
  data: Payment[];
  loading: boolean;
  fresh: boolean;
  error: string | null;
  lastFullSyncAt: number | null;
  lastVerifiedAt: number | null;
  rebuilding: boolean;
  /** Clears this device's payment cache and downloads it again. */
  rebuild: () => Promise<void>;
}

const INITIAL: PaymentSyncState = {
  payments: [], loading: true, fresh: false, error: null, invalid: null, lastFullSyncAt: null, lastVerifiedAt: null, rebuilding: false,
};

/**
 * The payments of `plan`, served from this device's cache and kept current by delta sync
 * (lib/payment-sync.ts). `plan === null` means "not ready yet": loading, nothing is read.
 * `knownClientIds` lets the cache drop receipts removed by Trash purges cheaply.
 * Pass `tombstones: false` for collectors, who cannot read receipt deletions.
 * `store` replaces this browser's shared cache (`paymentSyncStore()`) and must be a stable
 * instance. A cache built with `tombstones: false` never applied receipt deletions, so it
 * needs its own store: a session that tracks deletions must never adopt it.
 */
export function useSyncedPayments(
  plan: PaymentScopePlan | null,
  { knownClientIds, tombstones = true, store }: { knownClientIds?: readonly string[]; tombstones?: boolean; store?: SyncStore } = {},
): SyncedPaymentsState {
  const engine = useRef<PaymentSync | null>(null);
  const latest = useRef({ plan, knownClientIds });
  latest.current = { plan, knownClientIds };
  const [state, setState] = useState<PaymentSyncState>(INITIAL);

  useEffect(() => {
    const sync = new PaymentSync({ remote: firestorePaymentRemote, store: store ?? paymentSyncStore(), tombstones });
    engine.current = sync;
    const unsubscribe = sync.subscribe(setState);
    if (latest.current.knownClientIds) sync.setKnownClients(latest.current.knownClientIds);
    if (latest.current.plan) sync.setPlan(latest.current.plan);
    sync.start();
    setState(sync.getState());
    const retry = () => sync.poke();
    const retryWhenVisible = () => { if (document.visibilityState === 'visible') sync.poke(); };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', retryWhenVisible);
    return () => {
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', retryWhenVisible);
      unsubscribe();
      sync.stop();
      if (engine.current === sync) engine.current = null;
    };
  }, [tombstones, store]);

  // A string identity, so a new-but-equal plan changes nothing.
  const planKey = plan ? JSON.stringify([plan.since, plan.fullHistoryClientIds]) : null;
  useEffect(() => {
    if (latest.current.plan) engine.current?.setPlan(latest.current.plan);
  }, [planKey]);

  useEffect(() => {
    if (knownClientIds) engine.current?.setKnownClients(knownClientIds);
  }, [knownClientIds]);

  const rebuild = useCallback(() => engine.current?.rebuild() ?? Promise.resolve(), []);
  return useMemo<SyncedPaymentsState>(() => ({
    data: state.payments,
    loading: state.loading,
    fresh: state.fresh,
    error: state.error ? describeError(state.error) : state.invalid,
    lastFullSyncAt: state.lastFullSyncAt,
    lastVerifiedAt: state.lastVerifiedAt,
    rebuilding: state.rebuilding,
    rebuild,
  }), [state, rebuild]);
}
