import { OUTBOX_STORE, withStore } from "./idb";

// Everything about notes that the server does not know: writes waiting to be
// replayed, in order, once there is a connection — and `HELD` notes, which the user
// chose to keep on this device and which are never sent until they say so. Keeping
// both here is what makes a held note safe: the read cache is overwritten by every
// refresh, this store never is. Publishing one is just changing its kind.
//
// Storage only — the requests themselves live in libs/notes.js, so there
// is still exactly one place that knows how a note is saved.
//
// Order is insertion order, which is why the store auto-increments its key: an
// update queued after a create has to be applied after it. Nothing here retries or
// schedules anything; the queue is inert until something calls the flush.

export const CREATE = "note:create";
export const UPDATE = "note:update";
export const DELETE = "note:delete";
export const HELD = "note:held";

// A note that exists only in this browser. The prefix is what tells every other
// code path that this id was never issued by the server, so it must not be sent
// in a URL and it will be replaced when the create is finally accepted.
const LOCAL_PREFIX = "local:";

export const newLocalId = () =>
  `${LOCAL_PREFIX}${
    // Available in every secure context, which a PWA already has to be. The
    // fallback only matters when the app is served over plain http in dev.
    crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`
  }`;

export const isLocalId = (id) =>
  typeof id === "string" && id.startsWith(LOCAL_PREFIX);

// The pending count drives a badge, so the UI has to hear about changes rather
// than poll for them.
const listeners = new Set();

export function onQueueChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function announce() {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.warn("Outbox listener failed:", error);
    }
  }
}

/** Appends an item. Returns its id, or null if the queue is unavailable. */
export async function enqueue(owner, item) {
  const id = await withStore(OUTBOX_STORE, "readwrite", (store, asPromise) =>
    asPromise(store.add({ ...item, owner, queuedAt: Date.now() }))
  );
  announce();
  return id ?? null;
}

/** This owner's queued writes, oldest first. */
export async function listQueue(owner) {
  if (!owner) return [];
  const items = await withStore(
    OUTBOX_STORE,
    "readonly",
    (store, asPromise) => asPromise(store.index("owner").getAll(owner)),
    []
  );
  return (items ?? []).sort((a, b) => a.id - b.id);
}

/** How many items are waiting to be sent. Held notes are not waiting. */
export async function countQueued(owner) {
  return (await listQueue(owner)).filter((item) => item.kind !== HELD).length;
}

const nextRev = (item) => (item.rev ?? 0) + 1;

/**
 * Applies `patch` (an object, or a function of the current item) in place, keeping
 * the id and therefore the position. Reads and writes in one transaction, because
 * the flush may be retiring the same item. Returns the updated item, null if it no
 * longer exists, or false if storage failed.
 */
export async function updateItem(id, patch) {
  const result = await withStore(
    OUTBOX_STORE,
    "readwrite",
    async (store, asPromise) => {
      const current = await asPromise(store.get(id));
      if (!current) return null;
      const changes = typeof patch === "function" ? patch(current) : patch;
      const next = { ...current, ...changes, rev: nextRev(current) };
      store.put(next);
      return next;
    },
    false
  );
  announce();
  return result;
}

/**
 * Retires an item the server has accepted — unless it changed while the request was
 * in flight, in which case what was sent is already out of date. `followUp(current)`
 * then turns it into the write that is still owed.
 */
export async function settleItem(item, followUp) {
  await withStore(OUTBOX_STORE, "readwrite", async (store, asPromise) => {
    const current = await asPromise(store.get(item.id));
    // Gone means the store was wiped by a logout. There is nothing left to do.
    if (!current) return;
    if ((current.rev ?? 0) === (item.rev ?? 0)) store.delete(item.id);
    else store.put({ ...current, ...followUp(current), rev: nextRev(current) });
  });
  announce();
}

export async function removeItem(id) {
  await withStore(OUTBOX_STORE, "readwrite", (store) => store.delete(id));
  announce();
}
