import { firebaseConfig } from '../config/env';
import { createMemorySyncStore, mergeMeta, type SyncCommit, type SyncMeta, type SyncRecord, type SyncSnapshot, type SyncStore } from '../lib/payment-sync';

const VERSION = 1;
const RECORDS = 'records';
const TOMBSTONES = 'tombstones';
const META = 'meta';
const META_KEY = 'state';

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function completion(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error('The payment cache could not be saved.'));
  });
}

const touchesMeta = (change: SyncCommit) => !!change.clear || !!change.coverage?.length
  || change.watermark !== undefined || change.fullSyncAt !== undefined || change.verifiedAt !== undefined;

/**
 * The payment cache (lib/payment-sync.ts) in IndexedDB, shared by every tab of this browser.
 * Each commit is one transaction and follows the rules of `applyCommit`: a stored copy is
 * never replaced by an older one (another tab may have saved a newer one) and a receipt
 * deleted for good is never stored again. Without IndexedDB (some private windows) the
 * cache lives in memory, which only costs a fresh download on the next start.
 */
export function createIndexedDbSyncStore(name: string, factory: IDBFactory | undefined = globalThis.indexedDB): SyncStore {
  const fallback = createMemorySyncStore();
  let opened: Promise<IDBDatabase | null> | null = null;
  const open = () => opened ??= new Promise<IDBDatabase | null>((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      if (!factory) throw new Error('IndexedDB is unavailable.');
      request = factory.open(name, VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(RECORDS)) database.createObjectStore(RECORDS, { keyPath: 'id' });
      if (!database.objectStoreNames.contains(TOMBSTONES)) database.createObjectStore(TOMBSTONES);
      if (!database.objectStoreNames.contains(META)) database.createObjectStore(META);
    };
    request.onsuccess = () => {
      const database = request.result;
      // A newer app version in another tab needs to upgrade the database: let it.
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => resolve(null);
  });

  return {
    async load(): Promise<SyncSnapshot> {
      const database = await open();
      if (!database) return fallback.load();
      const transaction = database.transaction([RECORDS, TOMBSTONES, META], 'readonly');
      const [records, tombstones, meta] = await Promise.all([
        result(transaction.objectStore(RECORDS).getAll() as IDBRequest<SyncRecord[]>),
        result(transaction.objectStore(TOMBSTONES).getAllKeys()),
        result(transaction.objectStore(META).get(META_KEY) as IDBRequest<SyncMeta | undefined>),
      ]);
      return { records, tombstones: tombstones.filter((key): key is string => typeof key === 'string'), meta: meta ?? null };
    },

    async commit(change: SyncCommit): Promise<void> {
      const database = await open();
      if (!database) return fallback.commit(change);
      const transaction = database.transaction([RECORDS, TOMBSTONES, META], 'readwrite');
      const done = completion(transaction);
      const records = transaction.objectStore(RECORDS);
      const tombstones = transaction.objectStore(TOMBSTONES);
      if (change.clear) { records.clear(); tombstones.clear(); }
      for (const id of change.remove ?? []) records.delete(id);
      for (const id of change.tombstones ?? []) { tombstones.put(true, id); records.delete(id); }
      for (const record of change.put ?? []) {
        // Right after a wipe there is nothing to compare against.
        if (change.clear && !change.tombstones?.length) { records.put(record); continue; }
        const buried = tombstones.getKey(record.id);
        buried.onsuccess = () => {
          if (buried.result !== undefined) return;
          const stored = records.get(record.id) as IDBRequest<SyncRecord | undefined>;
          stored.onsuccess = () => {
            if (!stored.result || record.version >= stored.result.version) records.put(record);
          };
        };
      }
      if (touchesMeta(change)) {
        const metaStore = transaction.objectStore(META);
        const current = metaStore.get(META_KEY) as IDBRequest<SyncMeta | undefined>;
        current.onsuccess = () => {
          const next = mergeMeta(current.result ?? null, change);
          if (next) metaStore.put(next, META_KEY); else metaStore.delete(META_KEY);
        };
      }
      await done;
    },
  };
}

let shared: SyncStore | null = null;

/** One connection per page, shared by every engine instance (StrictMode mounts twice). */
export function paymentSyncStore(): SyncStore {
  return shared ??= createIndexedDbSyncStore(`mcl-payment-sync-${firebaseConfig.projectId}`);
}
