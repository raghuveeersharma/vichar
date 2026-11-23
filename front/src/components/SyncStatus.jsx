import { useCallback, useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { CloudOffIcon, RefreshCwIcon, UploadCloudIcon } from "lucide-react";
import { useAuth } from "../context/auth-context";
import useOnline from "../hooks/useOnline";
import { countQueued, onQueueChange } from "../libs/outbox";
import { flushOutbox } from "../libs/notes";
import { warmOfflineCopy } from "../libs/localChanges";

// How long to wait before trying a stopped flush again: doubling from the first to
// the last, so a server that is down or rate limiting is not hammered.
const RETRY_FIRST = 15_000;
const RETRY_LAST = 5 * 60_000;

// Lets the page's own requests go first, so this usually finds nothing to do.
const WARM_DELAY = 4_000;

/**
 * The connectivity bar, and the thing that actually sends the offline queue.
 *
 * Mounted once above the routes rather than per page, because a reconnect has to be
 * noticed wherever the user happens to be — and because the toast that reports the
 * result would otherwise be unmounted by the navigation that often follows.
 */
const SyncStatus = () => {
  const { user } = useAuth();
  const owner = user?._id;
  const online = useOnline();

  const [pending, setPending] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const busy = useRef(false);
  const retryDelay = useRef(RETRY_FIRST);

  useEffect(() => {
    if (!owner) {
      setPending(0);
      return;
    }
    let alive = true;
    const refresh = async () => {
      const count = await countQueued(owner);
      if (alive) setPending(count);
    };
    refresh();
    const unsubscribe = onQueueChange(refresh);
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [owner]);

  // `quiet` is for attempts nobody asked for: they report what got through, but
  // not that it is still not working — the bar already says so.
  const sync = useCallback(async ({ quiet = false } = {}) => {
    if (!owner || busy.current) return;
    busy.current = true;
    setSyncing(true);
    try {
      const { sent, kept, copied, stopped } = await flushOutbox(owner);
      retryDelay.current = stopped
        ? Math.min(retryDelay.current * 2, RETRY_LAST)
        : RETRY_FIRST;
      if (sent) {
        toast.success(
          sent === 1 ? "1 change synced" : `${sent} changes synced`
        );
      }
      if (copied) {
        toast(
          copied === 1
            ? "A note was also changed on another device — your offline version was saved as a separate note"
            : `${copied} notes were also changed on another device — your offline versions were saved as separate notes`,
          { duration: 10000 }
        );
      }
      if (kept) {
        // Rejected outright, so repeating them is pointless — but the text is the
        // user's, so it stays here as a device-only note that says what went wrong.
        toast.error(
          kept === 1
            ? "The server refused 1 note — it is kept on this device"
            : `The server refused ${kept} notes — they are kept on this device`,
          { duration: 10000 }
        );
      }
      if (stopped && !quiet && (await countQueued(owner))) {
        // Stopped on something retryable, so the queue is still intact. The bar
        // below keeps offering the retry.
        toast.error("Could not finish syncing — will try again");
      }
    } finally {
      busy.current = false;
      setSyncing(false);
      setPending(await countQueued(owner));
    }
  }, [owner]);

  // Fires on mount when there is already a connection, and on every
  // offline → online flip. Deliberately not keyed on `pending`: a flush that
  // stopped on a retryable failure would then immediately re-run itself, which is
  // a request loop rather than a retry.
  useEffect(() => {
    if (!owner || !online) return;
    retryDelay.current = RETRY_FIRST;
    sync();
  }, [owner, online, sync]);

  // That case waits its turn here instead. The "online" event is not enough on its
  // own: it fires before a connection is really usable, and not at all when it was
  // the server that was unreachable.
  const waiting = pending > 0;
  useEffect(() => {
    if (!owner || !online || !waiting || syncing) return;
    const timer = setTimeout(() => sync({ quiet: true }), retryDelay.current);
    return () => clearTimeout(timer);
  }, [owner, online, waiting, syncing, sync]);

  useEffect(() => {
    if (!owner || !online) return;
    let current = true;
    const timer = setTimeout(() => {
      warmOfflineCopy(owner, () => current).catch((error) =>
        console.warn("Could not refresh the offline copy:", error)
      );
    }, WARM_DELAY);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [owner, online]);

  if (!owner) return null;
  if (online && pending === 0) return null;

  return (
    <div className="mx-auto mt-3 max-w-6xl px-3 sm:px-4">
      <div className="glass-panel flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm">
        {online ? (
          <UploadCloudIcon className="size-4 shrink-0 text-primary" />
        ) : (
          <CloudOffIcon className="size-4 shrink-0 text-base-content/60" />
        )}
        <span className="text-base-content/80">
          {online
            ? syncing
              ? "Syncing your changes..."
              : `${pending} ${pending === 1 ? "change" : "changes"} waiting to sync`
            : "You're offline — showing your saved notes"}
        </span>
        {!online && pending > 0 && (
          <span className="text-base-content/60">
            {pending} {pending === 1 ? "change" : "changes"} will be sent when
            you reconnect
          </span>
        )}
        {online && pending > 0 && !syncing && (
          <button
            className="btn btn-ghost btn-xs gap-1"
            onClick={() => sync()}
            type="button"
          >
            <RefreshCwIcon className="size-3" />
            retry
          </button>
        )}
      </div>
    </div>
  );
};

export default SyncStatus;
