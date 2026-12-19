import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { disableNetwork } from 'firebase/firestore';
import { db } from '../config/firebase';
import { clearQuotaFreeze, formatQuotaReset, formatTimeRemaining, getQuotaFreeze, subscribeQuotaFreeze } from '../lib/quota';

/** Resume a minute after the reset, so the new day's allowance is surely available. */
const RESUME_DELAY_MS = 60_000;
const COUNTDOWN_MS = 30_000;

function resume(): void {
  clearQuotaFreeze();
  window.location.reload();
}

/**
 * Full-screen notice for a used-up free tier (Firestore `resource-exhausted`).
 *
 * Every open tab freezes together, and the freeze survives reloads until the daily reset
 * (midnight Pacific time): until then each request would fail, and half-loaded balances
 * could mislead. Firestore traffic stops meanwhile; "Try again" and the automatic resume
 * reload the page, which reconnects. The freeze state lives in lib/quota.ts.
 */
export function QuotaFreeze() {
  const freeze = useSyncExternalStore(subscribeQuotaFreeze, getQuotaFreeze, () => null);
  const [now, setNow] = useState(() => Date.now());
  const dialogRef = useRef<HTMLDialogElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    if (!freeze) return;
    // Listeners would keep retrying against the used-up allowance.
    void disableNetwork(db).catch(() => undefined);
    const dialog = dialogRef.current;
    // A modal <dialog> sits above everything else and makes the rest of the page inert.
    if (dialog && !dialog.open) dialog.showModal();
    buttonRef.current?.focus();
    setNow(Date.now());
    const countdown = window.setInterval(() => setNow(Date.now()), COUNTDOWN_MS);
    const resumeTimer = window.setTimeout(resume, Math.max(0, freeze.resetAt + RESUME_DELAY_MS - Date.now()));
    return () => { window.clearInterval(countdown); window.clearTimeout(resumeTimer); };
  }, [freeze]);

  if (!freeze) return null;
  return (
    <dialog
      ref={dialogRef}
      className="modal quota-freeze"
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => event.preventDefault()}
    >
      <div className="modal-body">
        <p className="quota-freeze-badge">Daily limit reached</p>
        <h2 id={titleId}>You have used up today's free tier</h2>
        <div id={descriptionId}>
          <p>This workspace runs on the free Spark plan, and today's free database allowance is used up. The workspace is paused so that balances and receipts are not shown half-loaded.</p>
          <p className="quota-freeze-reset">
            Resumes automatically after <strong>{formatQuotaReset(freeze.resetAt)}</strong> (Philippine time)
            <span className="quota-freeze-countdown">{formatTimeRemaining(freeze.resetAt - now)} left</span>
          </p>
          <p>Saved records are safe. Saving is paused until then.</p>
        </div>
        <p className="quota-freeze-note">An administrator can remove the daily limit by moving the project to the pay-as-you-go Blaze plan.</p>
        <div className="modal-actions">
          <button ref={buttonRef} type="button" className="btn btn-primary" onClick={resume}>Try again</button>
        </div>
      </div>
    </dialog>
  );
}
