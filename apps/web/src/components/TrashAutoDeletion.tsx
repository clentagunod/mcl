import { useEffect, useRef, useState } from 'react';
import { useSettings } from '../context/SettingsContext';
import { describeError } from '../lib/errors';
import { purgeExpiredClientTrash } from '../services/client-trash-operations';
import { isTrashCleanupDue, markTrashCleanupDone, TRASH_CLEANUP_CHECK_MS } from '../lib/cleanup-schedule';

const BACKLOG_RETRY_MS = 60_000;

function browserStorage(): Storage | undefined {
  try { return window.localStorage; } catch { return undefined; }
}

/**
 * Runs for the whole admin session, regardless of the currently selected page.
 * Passes are shared across tabs: only one pass per interval runs in this browser.
 */
export function TrashAutoDeletion() {
  const { settings, loading, error } = useSettings();
  const [cleanupError, setCleanupError] = useState('');
  const running = useRef(false);

  useEffect(() => {
    if (loading || error) return;
    const controller = new AbortController();
    const days = settings.trash.autoDeleteDays;
    let followUp: number | undefined;
    async function clean() {
      if (running.current || controller.signal.aborted) return;
      // Another tab (or an earlier visit) finished a pass recently: nothing to do.
      if (!isTrashCleanupDue(browserStorage(), days)) { setCleanupError(''); return; }
      running.current = true;
      try {
        const hasMore = await purgeExpiredClientTrash(controller.signal, days);
        if (controller.signal.aborted) return;
        setCleanupError('');
        // A full batch means a backlog: continue soon instead of waiting a whole interval.
        if (hasMore) followUp = window.setTimeout(() => void clean(), BACKLOG_RETRY_MS);
        else markTrashCleanupDone(browserStorage(), days);
      } catch (caught) {
        if (!controller.signal.aborted) setCleanupError(describeError(caught));
      } finally { running.current = false; }
    }
    void clean();
    // Cheap local check; a pass (and its Firestore reads) runs only when one is due.
    const timer = window.setInterval(() => void clean(), TRASH_CLEANUP_CHECK_MS);
    window.addEventListener('online', clean);
    return () => { controller.abort(); window.clearInterval(timer); window.clearTimeout(followUp); window.removeEventListener('online', clean); };
  }, [loading, error, settings.trash.autoDeleteDays]);

  return cleanupError ? <p className="alert alert-warning" role="status">Trash cleanup could not finish: {cleanupError} Cleanup will retry automatically.</p> : null;
}
