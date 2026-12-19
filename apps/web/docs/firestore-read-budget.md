# Firestore read budget

The workspace runs on the free Spark plan: **50,000 document reads per day** (plus daily
write and delete quotas). The allowance resets at midnight Pacific time, which is 3 PM
(during US daylight saving time) or 4 PM Philippine time. This page explains where reads
go and the rules that keep them low. Read it before adding a Firestore listener or query.

## What costs reads

| Operation | Cost |
| --- | --- |
| A listener's first result, `getDocs` or `getDocsFromServer` | 1 read per document returned (an empty result still costs 1) |
| A listener that was disconnected for more than 30 minutes | Billed again in full, as a new query |
| A later change to a listened document | 1 read per changed document |
| `count()` aggregation | 1 read per 1,000 index entries (minimum 1) |
| A transaction | 1 read per document it reads |
| `get()` / `exists()` in security rules | 1 read per document, per request |

## Where the reads went, and what changed

| Source | Before | Now |
| --- | --- | --- |
| Payments (`DataProvider`) | Every page load, new tab (Print Studio, Settings, …) and Android app start read every payment in scope again | A cache on each device: only changes are read (see below) |
| Settings setup (`initializeSettings`) | A transaction reading all 11 settings documents on every page load and new tab | Runs only when a settings document is actually missing |
| Trash auto-deletion | A pass (2–3 reads) every 15 minutes per browser | A pass every 6 hours per browser, without the separate policy read |
| Clients, collectors, holidays and settings listeners | 1 read per document on a cold start | Unchanged. Firestore's persistent cache resumes them cheaply within 30 minutes |
| Native Android app (`apps/android2`) | A background job re-downloads every client, payment (all history) and holiday, plus accounts and Trash for admins, every 15 minutes while signed in | **Unchanged.** See [the native Android app](#not-covered-the-native-android-app-appsandroid2) |

Rough example with 300 clients and 20,000 payments in scope:

- **Before:** about 20,300 reads on every page load, Print Studio tab or app start.
- **Now:** the first visit on each device still costs about 20,300. After that, a visit
  costs about 300 (clients) plus only the receipts created, corrected or deleted since
  that device's last visit. Add about 30 reads for a count check at most every 3 hours,
  and one full download per device per week.

### Not covered: the native Android app (`apps/android2`)

`apps/android2` is a separate native Kotlin app with its own Firestore code, so this change
does not reach it:

- `WorkspaceSyncScheduler` runs `WorkspaceSyncWorker` every 15 minutes, even while the app
  is closed, as long as someone is signed in and the device is online.
- Each run (`FirebaseAdminRepository.refresh`) scans the whole `clients`, `payments` and
  `holidays` collections, plus `users` and `clientTrash` for admins.

With the example above, one run costs about 20,300 reads, so about three runs use up the
daily 50,000. One signed-in phone can exhaust the quota by itself.

If that app is installed anywhere, sign it out or uninstall it until its sync reads only
changes, as the web cache does.

## The payment cache

Code: `src/lib/payment-sync.ts` (the engine; pure, unit-tested),
`src/services/payment-sync-remote.ts` (Firestore queries),
`src/services/payment-sync-store.ts` (IndexedDB) and `src/hooks/useSyncedPayments.ts`.

- **What is cached.** The same payments the workspace showed before
  (`lib/payment-scope.ts`): every receipt dated on or after `since`, plus the full history
  of up to 25 long-running clients. The cache is stored in IndexedDB, one database per
  browser and Firebase project, shared by every tab. Android collectors use a separate
  database (`useSyncedPayments`' `store` option), because their cache never applies
  receipt deletions.
- **First visit.** One full download of that scope, the same cost as one page load used
  to be.
- **After that.** Three small listeners read only what changed after the cache's
  *watermark*, minus a 5-minute overlap:
  - payments with `createdAt` after it (new receipts);
  - payments with `updatedAt` after it (corrections);
  - `receiptDeletions` with `deletedAt` after it (deletions; admins only).

  The watermark only moves forward on server times the rules enforce (`createdAt`,
  `deletedAt`), never more than 10 minutes ahead of the device clock, and only once every
  listener is confirmed by the server. The listeners restart every hour (when something
  changed), so a reconnect after a laptop wakes up never re-reads hours of changes.
- **Safety nets.** Some changes leave no trace in those listeners: Trash purges, edits in
  the Firebase console, and corrections from Android builds older than this change.
  - Every 3 hours, `count()` queries compare the server with the cache, month by month and
    per full-history client. A difference is checked again 2 seconds later, then narrowed
    down by halves to a few days, and only those days are downloaded again.
  - Receipts of removed clients are dropped with one count per client.
  - Every 7 days, each device downloads its whole scope again. If another tab of the same
    browser has just done it, its result is reused.
  - **Settings → General → Payment cache on this device → Rebuild payment cache** clears
    this device's cache and downloads it again.
- **Freshness.** Payment entry and renewals still require confirmed data. The
  "awaiting server confirmation" notice shows until the listeners are confirmed, the
  plan is fully cached and, after more than 3 hours away, the count check has passed.

### Contract every writer must keep

- **New receipts:** `createdAt: serverTimestamp()`. The rules already enforce it.
- **Corrections:** `updatedAt: serverTimestamp()`. `updatePayment` does this. Any new
  code path that edits a payment must stamp it too, or other devices miss the edit until
  their weekly full download.
- **Deletions:** write `receiptDeletions/{id}` with `deletedAt: serverTimestamp()`, as
  `deletePayment` does. Trash purges delete without a record; the count check catches them.
- **Console edits:** these never reach the listeners. Added and deleted receipts show up
  within 3 hours. Field edits show up within 7 days, or immediately after a rebuild.

### Deploying

- No rules or index changes are needed. Every cache query uses one field, so the automatic
  single-field indexes serve it.
- Publish the website and rebuild the Android APK together. Older APKs correct receipts
  without `updatedAt`, so other devices miss those corrections until their weekly full
  download.
- Expect one full payment download per device on its first visit after the update.
- The cache stays in the browser after sign-out, like Firestore's own offline cache.
  Use private windows on shared computers.

## Free-tier freeze notice

When Firestore answers `resource-exhausted` (a daily quota is used up), `lib/quota.ts`
records the next reset time in `localStorage`. `components/QuotaFreeze.tsx` then covers
every open tab of that browser, including the login page:

- it explains that the free Spark plan's daily allowance is used up;
- it shows the reset time in Philippine time and a countdown;
- it stops Firestore traffic until the reset.

The notice stays through reloads until the reset. It resumes automatically a minute after
the reset; **Try again** clears it at once. The Android app shows the same notice
(`apps/android/mobile/src/QuotaFreeze.tsx`).

## Rules of thumb for new code

- Never listen to a growing collection as a whole. Scope the query by date or client, or
  extend the payment cache.
- Open shared listeners once (`DataProvider`), not per page.
- Avoid `getDocsFromServer` on every render, in loops or per item. Use `count()` for checks.
- Share periodic jobs across tabs through `localStorage` (see `lib/cleanup-schedule.ts`),
  and run them as rarely as the business rule allows.
- Create listeners with `subscribeToQuery`, or call `reportQuotaError` in their error
  handlers, so a used-up quota freezes the workspace instead of showing partial data.

## Verifying

- `npm test`: engine (`src/lib/payment-sync.test.ts`), Firestore queries
  (`src/services/payment-sync-remote.test.ts`) and quota handling (`src/lib/quota.test.ts`).
- `npx playwright test tests/payment-sync-store.e2e.ts tests/quota-freeze.e2e.ts`:
  real IndexedDB and the notice in Chrome, with Firebase blocked.
- `npm run test:spark` (needs Java 21): a correction stores `updatedAt` as a server time.
- Production usage: Firebase console → Firestore Database → Usage.
