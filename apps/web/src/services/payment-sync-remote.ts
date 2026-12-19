import {
  collection, getCountFromServer, getDocsFromServer, onSnapshot, query, Timestamp, where,
  type DocumentData, type Query, type QueryDocumentSnapshot,
} from 'firebase/firestore';
import { db } from '../config/firebase';
import type { SyncRecord, SyncRegion, SyncRemote } from '../lib/payment-sync';
import { reportQuotaError } from '../lib/quota';
import { paymentFromDoc } from './converters';

/**
 * Firestore access for the payment cache (lib/payment-sync.ts). Every query uses a single
 * field, so the automatic single-field indexes serve it: no composite index is needed.
 */

function millis(value: unknown): number | null {
  return value instanceof Timestamp ? value.toMillis() : null;
}

/** Keeps the raw region fields even when the receipt is invalid, so cached counts match the server. */
export function toSyncRecord(snapshot: QueryDocumentSnapshot): SyncRecord {
  const data: DocumentData = snapshot.data();
  const createdAt = millis(data.createdAt);
  const base = {
    id: snapshot.id,
    version: Math.max(createdAt ?? 0, millis(data.updatedAt) ?? 0),
    createdAt,
    paymentDate: typeof data.paymentDate === 'string' ? data.paymentDate : null,
    clientId: typeof data.clientId === 'string' ? data.clientId : null,
  };
  try {
    return { ...base, payment: paymentFromDoc(snapshot) };
  } catch (error) {
    return { ...base, payment: null, error: error instanceof Error ? error.message : `Invalid record ${snapshot.id}.` };
  }
}

function regionQuery(region: SyncRegion): Query {
  const payments = collection(db, 'payments');
  if (region.kind === 'client') return query(payments, where('clientId', '==', region.clientId));
  return region.to === undefined
    ? query(payments, where('paymentDate', '>=', region.from))
    : query(payments, where('paymentDate', '>=', region.from), where('paymentDate', '<', region.to));
}

/** A used-up free tier freezes the whole workspace (lib/quota.ts), whichever read hit it. */
async function reported<T>(read: Promise<T>): Promise<T> {
  try { return await read; } catch (error) { reportQuotaError(error); throw error; }
}

export const firestorePaymentRemote: SyncRemote = {
  fetch: (region) => reported(getDocsFromServer(regionQuery(region))).then((snapshot) => snapshot.docs.map(toSyncRecord)),
  count: (region) => reported(getCountFromServer(regionQuery(region))).then((snapshot) => snapshot.data().count),
  listen(feed, after, next, fail) {
    const field = feed === 'created' ? 'createdAt' : 'updatedAt';
    return onSnapshot(
      query(collection(db, 'payments'), where(field, '>', Timestamp.fromMillis(after))),
      { includeMetadataChanges: true },
      (snapshot) => {
        // Pending local writes are previews, like cached results: wait for the server.
        const fromCache = snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites;
        next({ fromCache, records: fromCache ? [] : snapshot.docs.map(toSyncRecord) });
      },
      (error) => { reportQuotaError(error); fail(error); },
    );
  },
  listenDeletions(after, next, fail) {
    return onSnapshot(
      query(collection(db, 'receiptDeletions'), where('deletedAt', '>', Timestamp.fromMillis(after))),
      { includeMetadataChanges: true },
      (snapshot) => {
        const fromCache = snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites;
        next({ fromCache, deletions: fromCache ? [] : snapshot.docs.map((document) => ({ id: document.id, deletedAt: millis(document.data().deletedAt) })) });
      },
      (error) => { reportQuotaError(error); fail(error); },
    );
  },
};
