import { useEffect, useMemo, useRef, useState } from 'react';
import { describeError } from '../lib/errors';
import { paymentScopeKey, type PaymentScope } from '../lib/payment-scope';
import { subscribePayments } from '../services/payments';
import type { Payment } from '../types';

interface Feed {
  data: Payment[];
  loading: boolean;
  fresh: boolean;
  error: string | null;
  stop: () => void;
}

export interface PaymentFeedsState {
  data: Payment[];
  loading: boolean;
  error: string | null;
  fresh: boolean;
}

/**
 * Keeps one live listener per payment scope and merges them (de-duplicated by id).
 * When the scopes change, only the added/removed listeners are opened/closed:
 * re-opening an unchanged query would be billed again for its documents.
 * `scopes === null` means "not ready yet" (reported as loading, nothing is read).
 * After the first load, scope changes report `fresh: false` instead of `loading: true`.
 */
export function usePaymentFeeds(scopes: readonly PaymentScope[] | null): PaymentFeedsState {
  const feeds = useRef(new Map<string, Feed>());
  const [version, setVersion] = useState(0);
  const settled = useRef(false);
  // A string identity, so a new-but-equal `scopes` array changes nothing.
  const keysId = scopes ? JSON.stringify([...new Set(scopes.map(paymentScopeKey))].sort()) : null;
  const keys = useMemo(() => (keysId === null ? null : JSON.parse(keysId) as string[]), [keysId]);

  useEffect(() => {
    const current = feeds.current;
    const wanted = new Map((scopes ?? []).map((scope) => [paymentScopeKey(scope), scope]));
    for (const [key, feed] of current) {
      if (!wanted.has(key)) { feed.stop(); current.delete(key); }
    }
    for (const [key, scope] of wanted) {
      if (current.has(key)) continue;
      const feed: Feed = { data: [], loading: true, fresh: false, error: null, stop: () => {} };
      current.set(key, feed);
      const changed = () => { if (current.get(key) === feed) setVersion((value) => value + 1); };
      feed.stop = subscribePayments(
        (data, metadata) => { Object.assign(feed, { data, loading: false, error: null, fresh: !metadata?.fromCache && !metadata?.hasPendingWrites }); changed(); },
        (error) => { Object.assign(feed, { loading: false, fresh: false, error: describeError(error) }); changed(); },
        scope,
      );
    }
    setVersion((value) => value + 1);
    // `keysId` captures every scope; `scopes` itself may be a new array with equal content.
  }, [keysId]);

  useEffect(() => {
    const current = feeds.current;
    return () => { current.forEach((feed) => feed.stop()); current.clear(); };
  }, []);

  return useMemo<PaymentFeedsState>(() => {
    if (!keys) return { data: [], loading: true, error: null, fresh: false };
    const active = keys.map((key) => feeds.current.get(key)).filter((feed): feed is Feed => !!feed);
    // A key without a feed yet means its listener is about to open.
    const pending = active.length < keys.length;
    const byId = new Map<string, Payment>();
    for (const feed of active) for (const payment of feed.data) byId.set(payment.id, payment);
    const loading = pending || active.some((feed) => feed.loading);
    // Only the first load reports `loading`: pages swap to a loading screen (and would
    // close open dialogs) on it. Later scope changes report `fresh: false` until confirmed.
    if (!loading) settled.current = true;
    return {
      data: [...byId.values()],
      loading: loading && !settled.current,
      error: active.find((feed) => feed.error)?.error ?? null,
      fresh: !pending && active.every((feed) => feed.fresh),
    };
    // `version` signals that a feed's contents changed.
  }, [keys, version]);
}
