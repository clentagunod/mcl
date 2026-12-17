import { getApps, initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager } from 'firebase/firestore';
import { firebaseConfig } from './env';

const app = initializeApp(firebaseConfig);

export const auth = getAuth(app);

/**
 * Firestore with a persistent (IndexedDB) cache shared by every open tab.
 *
 * Why: the workspace listens to whole collections (clients, payments, ...). With the
 * default in-memory cache, every reload and every new tab (Print Studio, Settings and
 * "Main website" all open in new tabs) re-downloads and is billed for every document.
 * With this cache:
 * - one tab owns the network listeners and the other tabs read its results locally;
 * - a reload or re-listen resumes from the stored data, so Firestore bills only the
 *   documents that changed (when resumed within ~30 minutes of the last connection).
 *
 * Snapshots served from this cache arrive with `fromCache: true`. The app already
 * treats those as unconfirmed (see `useSubscription`'s `fresh` flag), so writes still
 * wait for server-confirmed data. If IndexedDB is unavailable (e.g. some private
 * windows) the SDK logs a warning and falls back to the in-memory cache.
 */
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
});

const PROVISIONING_APP_NAME = 'collector-provisioning';

/**
 * A separate Firebase app instance used only to create collector and admin accounts.
 *
 * Why: `createUserWithEmailAndPassword` signs the new user in. Doing that on the main
 * app would log the admin out. A second app has its own independent login session,
 * so the admin stays signed in on the main app.
 */
export function getProvisioningAuth() {
  const existing = getApps().find((candidate) => candidate.name === PROVISIONING_APP_NAME);
  return getAuth(existing ?? initializeApp(firebaseConfig, PROVISIONING_APP_NAME));
}
