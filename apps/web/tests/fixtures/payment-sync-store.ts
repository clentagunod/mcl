import { createIndexedDbSyncStore } from '../../src/services/payment-sync-store';

// Exposes only the storage layer of the payment cache: no Firebase is loaded on this page.
declare global { interface Window { createSyncStore: typeof createIndexedDbSyncStore } }
window.createSyncStore = createIndexedDbSyncStore;
document.body.dataset.ready = 'true';
