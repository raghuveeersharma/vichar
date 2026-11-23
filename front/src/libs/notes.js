import toast from "react-hot-toast";
import api from "./axios";
import {
  FOLDERS,
  expireListings,
  findCachedNote,
  noteKey,
  readEntry,
  replaceCachedNote,
  syncNoteCaches,
} from "./cache";
import { UNFILED } from "./folders";
import { readResource } from "./localChanges";
import {
  CREATE,
  DELETE,
  HELD,
  UPDATE,
  enqueue,
  isLocalId,
  listQueue,
  newLocalId,
  removeItem,
  settleItem,
  updateItem,
} from "./outbox";

// Every note write goes through here, so there is exactly one place that knows how
// a mutation reaches the server, the cached copies of the data it changes, and —
// when there is no connection — the queue that will send it later.
//
// Writing through rather than invalidating is what makes an offline reload honest:
// dropping the cached lists would work online, where the next page load can just
// ask again, but a note created with no connection has nothing to ask. Patching
// means the same code path covers both.
//
// "No connection" includes the kind the browser does not notice: a request that
// never reaches the API is queued exactly like one that was never made.

const isOffline = () => navigator.onLine === false;

/** `folder` as the API and the note document want it: an id, or null for unfiled. */
export const toFolderId = (folder) =>
  !folder || folder === UNFILED ? null : folder;

/**
 * Refused because it cannot be done without a connection, as opposed to failed.
 * Carries no `response`, so the pages' existing status branches fall through to
 * this message rather than reporting a server error that never happened.
 */
function offlineRefusal(message) {
  const error = new Error(message);
  error.offlineRefusal = true;
  return error;
}

/** Shared by every page that says why a save did not reach the server. */
export const isOfflineRefusal = (error) => Boolean(error?.offlineRefusal);

// A save waits this long for the server before falling back to the queue. Long
// enough for a slow connection, short enough that a dead one does not leave the
// user watching a spinner. A request that did land after the timeout is harmless:
// creates carry a `clientId`, and updates and deletes repeat cleanly.
const WRITE_TIMEOUT = 15_000;

// `navigator.onLine` only knows about the network interface. These are the failures
// that mean "the API was not reached", whatever the browser believes.
const isUnreachable = (error) =>
  !error.response || [502, 503, 504].includes(error.response.status);

/**
 * A created or updated note comes back without its folder populated, so the label
 * NoteCard shows would be missing until the next full listing. The name is already
 * in the cached folder listing, so fill it in from there.
 */
async function withFolderName(owner, note) {
  if (!note?.folder || note.folderName) return note;
  const entry = await readEntry(owner, FOLDERS);
  const match = entry?.data?.folders?.find((f) => f._id === note.folder);
  return match ? { ...note, folderName: match.name } : note;
}

// ---------------------------------------------------------------------------
// Local ids
// ---------------------------------------------------------------------------

/**
 * The id a note goes by now. A page opened on a local id keeps that id in its URL
 * after the queue has sent the note and the server has issued a real one; writing
 * to the old id would go nowhere.
 */
export async function resolveNoteId(owner, id) {
  if (!isLocalId(id)) return id;
  if ((await listQueue(owner)).some((item) => item.noteId === id)) return id;
  const saved = await findCachedNote(
    owner,
    (note) => note.clientId === id && !isLocalId(note._id)
  );
  return saved?._id ?? id;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

async function enqueueOrThrow(owner, item) {
  if ((await enqueue(owner, item)) != null) return;
  // Private windows and full disks. Reporting "saved" here would be a lie the user
  // only finds out about after leaving the page that still holds their text.
  throw offlineRefusal(
    "This browser won't let the app store notes on this device, so nothing was saved"
  );
}

/** Refreshes the cached copies of a note from what the outbox now says about it. */
async function showLocalState(owner, id) {
  const entry = await readResource(owner, noteKey(id));
  if (entry) await syncNoteCaches(owner, { note: entry.data });
  return entry?.data ?? null;
}

/**
 * `saveToServer: false` keeps the note on this device: it is stored like a queued
 * create but never sent, until `publishNote` says otherwise.
 */
export async function createNote(
  owner,
  { title, content, folder, encrypted, saveToServer = true }
) {
  if (encrypted) {
    if (isOffline()) {
      // The key lives on the server and the client has no way to seal anything, so
      // queueing this would mean holding the plaintext in IndexedDB until a
      // connection returns — writing to disk exactly what the user asked to have
      // encrypted. Refusing is the only answer that keeps that promise. For the same
      // reason a failed request below is reported, never queued.
      throw offlineRefusal(
        "An encrypted note can only be created while you're online"
      );
    }
    const res = await api.post("/notes", { title, content, encrypted, folder });
    const note = await withFolderName(owner, res.data.note);
    await syncNoteCaches(owner, { note });
    return { note, queued: false, localOnly: false };
  }

  // Doubles as the server-side `clientId`, so the attempt below and a later replay
  // of it are recognisably the same create.
  const noteId = newLocalId();
  const payload = { title, content, folder: toFolderId(folder) };

  if (saveToServer && !isOffline()) {
    let res = null;
    try {
      res = await postNote(noteId, payload);
    } catch (error) {
      if (!isUnreachable(error)) throw error;
    }
    if (res) {
      const note = await withFolderName(owner, res.data.note);
      await syncNoteCaches(owner, { note });
      return { note, queued: false, localOnly: false };
    }
  }

  await enqueueOrThrow(owner, {
    kind: saveToServer ? CREATE : HELD,
    noteId,
    payload,
  });
  const note = await showLocalState(owner, noteId);
  return { note, queued: saveToServer, localOnly: !saveToServer };
}

const postNote = (clientId, payload) =>
  api.post(
    "/notes",
    { ...payload, clientId, encrypted: false },
    { timeout: WRITE_TIMEOUT }
  );

/**
 * `baseUpdatedAt` is the `updatedAt` of the version the user was editing. Only a
 * queued edit uses it: by the time that one is sent, the note may have been changed
 * on another device, and the server needs to know which version it started from.
 */
export async function updateNote(owner, id, input) {
  const { title, content, folder, isEncrypted, baseUpdatedAt } = input;
  const payload = { title, content, folder: toFolderId(folder) };

  if (isLocalId(id)) {
    // The server has never seen this id, so there is nothing to PUT — even with a
    // connection. The edit folds into the outbox item that *is* the note.
    const item = (await listQueue(owner)).find((i) => i.noteId === id);
    const updated =
      item && (await updateItem(item.id, { payload, syncError: undefined }));
    if (!updated) {
      const realId = await resolveNoteId(owner, id);
      if (realId !== id) {
        return updateNote(owner, realId, { ...input, baseUpdatedAt: undefined });
      }
      // Sent and lost track of, or deleted in another tab. Keep the text here
      // rather than guess at which note on the server it belongs to.
      await enqueueOrThrow(owner, { kind: HELD, noteId: id, payload });
    }
    const note = await showLocalState(owner, id);
    const localOnly = Boolean(note?.localOnly);
    return { note, queued: !localOnly, localOnly };
  }

  if (!isOffline()) {
    let res = null;
    try {
      // `folder` is always sent from this client, which is what makes an edit able
      // to move a note; the server only reassigns when the key is actually present.
      res = await api.put(
        `/notes/${id}`,
        { title, content, folder },
        isEncrypted ? undefined : { timeout: WRITE_TIMEOUT }
      );
    } catch (error) {
      if (isEncrypted || !isUnreachable(error)) throw error;
    }
    if (res) {
      // This save carries everything an earlier queued edit did and more, so
      // letting that one replay would put older text back.
      for (const item of await listQueue(owner)) {
        if (item.noteId === id && item.kind === UPDATE) await removeItem(item.id);
      }
      const note = await withFolderName(owner, res.data.note);
      await syncNoteCaches(owner, { note });
      return { note, queued: false, localOnly: false };
    }
  }

  const cached = (await readResource(owner, noteKey(id)))?.data;
  if (isEncrypted || cached?.isEncrypted) {
    // Same reason as an offline create: the body would have to sit in IndexedDB as
    // plaintext until it could be sent for sealing.
    throw offlineRefusal("An encrypted note can only be edited while you're online");
  }

  // Collapse rather than append: two edits to the same note are one update, because
  // the server would only keep the last one anyway. The first one's base version
  // and folder stand — they describe what the server still has.
  const pending = (await listQueue(owner)).find(
    (item) => item.kind === UPDATE && item.noteId === id
  );
  if (!pending || !(await updateItem(pending.id, { payload }))) {
    await enqueueOrThrow(owner, {
      kind: UPDATE,
      noteId: id,
      payload,
      baseUpdatedAt: baseUpdatedAt ?? cached?.updatedAt,
      fromFolder: cached ? (cached.folder ?? null) : undefined,
    });
  }
  // Seeds a copy when this note was never cached, so the edit has a note to show on.
  if (!cached) {
    const stamp = new Date().toISOString();
    await syncNoteCaches(owner, {
      note: { _id: id, ...payload, isEncrypted: false, createdAt: stamp, updatedAt: stamp },
    });
  }
  const note = await showLocalState(owner, id);
  return { note, queued: true, localOnly: false };
}

export async function deleteNote(owner, id) {
  if (isLocalId(id)) {
    const realId = await resolveNoteId(owner, id);
    if (realId !== id) return deleteNote(owner, realId);
    // Never reached the server, so there is nothing to delete there — dropping the
    // item *is* the delete. Unless it is on its way out right now: then it is only
    // marked, and the flush deletes whatever its request ends up creating.
    for (const item of await listQueue(owner)) {
      if (item.noteId !== id) continue;
      if (activeFlush && item.kind === CREATE) {
        await updateItem(item.id, { discarded: true });
      } else {
        await removeItem(item.id);
      }
    }
    await syncNoteCaches(owner, { removeId: id });
    return { queued: false };
  }

  let deleted = false;
  if (!isOffline()) {
    try {
      await api.delete(`/notes/${id}`, { timeout: WRITE_TIMEOUT });
      deleted = true;
    } catch (error) {
      if (!isUnreachable(error)) throw error;
    }
  }

  const cached = deleted ? null : (await readResource(owner, noteKey(id)))?.data;
  const queued = (await listQueue(owner)).filter((item) => item.noteId === id);
  if (!deleted && !queued.some((item) => item.kind === DELETE)) {
    const update = queued.find((item) => item.kind === UPDATE);
    await enqueueOrThrow(owner, {
      kind: DELETE,
      noteId: id,
      fromFolder: update ? update.fromFolder : cached && (cached.folder ?? null),
    });
  }
  // Queued edits to a note being deleted are pointless work and would fail with a
  // 404 after the delete lands.
  for (const item of queued) {
    if (item.kind === UPDATE) await removeItem(item.id);
  }
  await syncNoteCaches(owner, { removeId: id });
  return { queued: !deleted };
}

/**
 * Moves a device-only note onto the server: now if there is a connection, otherwise
 * as soon as there is one. `error` is the server's reason when it refused the note,
 * which then stays on this device.
 */
export async function publishNote(owner, id) {
  const find = async () =>
    (await listQueue(owner)).find((item) => item.noteId === id);

  const item = await find();
  if (item?.kind === HELD) {
    if (!(await updateItem(item.id, { kind: CREATE, syncError: undefined }))) {
      throw new Error("Could not update the note on this device");
    }
    await showLocalState(owner, id);
  }
  // A flush already running may have finished reading the queue before this item
  // joined it, so waiting for that one is not enough.
  const joined = Boolean(activeFlush);
  await flushOutbox(owner);
  if (joined) await flushOutbox(owner);

  const left = await find();
  return { queued: left?.kind === CREATE, error: left?.syncError ?? null };
}

/** Says what `publishNote` did. Shared by the card and the note page. */
export function reportPublish({ queued, error }) {
  if (error) {
    toast.error(`Not saved to the server: ${error}`, { duration: 6000 });
  } else if (queued) {
    toast.success("It will be saved to the server when you're back online");
  } else {
    toast.success("Saved to the server");
  }
}

/** Notes and changes that would be lost if this device's data were wiped now. */
export async function countUnsaved(owner) {
  return new Set((await listQueue(owner)).map((item) => item.noteId)).size;
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

// These say nothing about the item itself — the connection dropped again, the
// session expired, the origin is misconfigured, the server is busy — so the queue is
// kept intact and tried again later. Any other status is a verdict on the item that
// will not change however many times it is repeated.
const isRetryable = (error) => {
  const status = error.response?.status;
  return !status || [401, 403, 408, 425, 429].includes(status) || status >= 500;
};

let activeFlush = null;

/** Settles once no flush is running. Never rejects. */
export const whenFlushed = () => activeFlush ?? Promise.resolve();

/**
 * Sends whatever the outbox is holding, oldest first, and reconciles the cache with
 * what the server actually did. Calls made while one is running share it.
 *
 * Nothing the user wrote is ever discarded. A write the server refuses for good is
 * kept on this device as a note of its own, with the reason attached, so it is
 * still there to read, fix and send again.
 */
export function flushOutbox(owner) {
  // Assigned before anything is awaited: queries started by the same reconnect look
  // at `whenFlushed` to decide whether to hold their request back.
  activeFlush ??= inOneTab(() => replay(owner))
    .catch((error) => {
      console.error("Sync failed:", error);
      return null;
    })
    .then((result) => result ?? { sent: 0, kept: 0, copied: 0, stopped: true })
    .finally(() => {
      activeFlush = null;
    });
  return activeFlush;
}

// Every open tab hears the same "online" event. One of them does the sending; the
// others report that they did not, and look again on their next retry.
async function inOneTab(work) {
  if (!navigator.locks) return work();
  return navigator.locks.request("vichar:outbox", { ifAvailable: true }, (lock) =>
    lock ? work() : null
  );
}

async function replay(owner) {
  const result = { sent: 0, kept: 0, copied: 0, stopped: false };
  const tried = new Set();

  while (owner && !isOffline()) {
    // Read again each time round: an item can be edited, added or withdrawn while
    // the one before it is in flight.
    const item = (await listQueue(owner)).find((i) => i.kind !== HELD);
    if (!item) break;
    // Every outcome below removes the item or changes it. Seeing the same one twice
    // means storage is not accepting writes, and going on would resend it forever.
    const attempt = `${item.id}:${item.rev ?? 0}`;
    if (tried.has(attempt)) {
      result.stopped = true;
      break;
    }
    tried.add(attempt);

    try {
      await SEND[item.kind](owner, item);
      result.sent += 1;
    } catch (error) {
      if (isRetryable(error)) {
        result.stopped = true;
        break;
      }
      console.warn(`Server refused queued ${item.kind}:`, error);
      const outcome = await REFUSED[item.kind](owner, item, error.response);
      if (outcome) result[outcome] += 1;
    }
  }

  if (result.sent || result.kept || result.copied) await expireListings(owner);
  return result;
}

const SEND = {
  async [CREATE](owner, item) {
    if (item.discarded) return removeItem(item.id);

    const { payload } = item;
    const res = await postNote(item.noteId, payload);
    let { note } = res.data;
    // 200 means an earlier attempt had already created it, and its reply was lost.
    // The user may have edited the queued copy since, so bring the server up to date.
    if (
      res.status === 200 &&
      (note.title !== payload.title.trim() || note.content !== payload.content)
    ) {
      note = (
        await api.put(`/notes/${note._id}`, payload, { timeout: WRITE_TIMEOUT })
      ).data.note;
    }
    // Swapped in before the item is retired, so the note is never in neither place.
    await replaceCachedNote(
      owner,
      item.noteId,
      await withFolderName(owner, { ...note, clientId: item.noteId })
    );
    await settleItem(item, (current) => ({
      kind: current.discarded ? DELETE : UPDATE,
      discarded: undefined,
      noteId: note._id,
      baseUpdatedAt: note.updatedAt,
      fromFolder: note.folder ?? null,
    }));
  },

  async [UPDATE](owner, item) {
    const res = await api.put(
      `/notes/${item.noteId}`,
      { ...item.payload, baseUpdatedAt: item.baseUpdatedAt },
      { timeout: WRITE_TIMEOUT }
    );
    const { note } = res.data;
    await settleItem(item, () => ({
      baseUpdatedAt: note.updatedAt,
      fromFolder: note.folder ?? null,
    }));
    await syncNoteCaches(owner, { note: await withFolderName(owner, note) });
  },

  async [DELETE](owner, item) {
    try {
      await api.delete(`/notes/${item.noteId}`, { timeout: WRITE_TIMEOUT });
    } catch (error) {
      // Already gone, which is what was asked for.
      if (error.response?.status !== 404) throw error;
    }
    await removeItem(item.id);
    await syncNoteCaches(owner, { removeId: item.noteId });
  },
};

// Each returns the counter to bump, or nothing when the item was only adjusted and
// will be sent again on the next turn of the loop.
const REFUSED = {
  async [CREATE](owner, item, response) {
    if (response.status === 404 && item.payload.folder) {
      // The folder was deleted elsewhere. The note does not have to go with it.
      await updateItem(item.id, ({ payload }) => ({
        payload: { ...payload, folder: null },
      }));
      return null;
    }
    await updateItem(item.id, { kind: HELD, syncError: reasonFrom(response) });
    await showLocalState(owner, item.noteId);
    return "kept";
  },

  async [UPDATE](owner, item, response) {
    const { status, data } = response;
    if (status === 404 && item.payload.folder) {
      // Either the target folder is gone or the note is. Leaving the folder out of
      // the next attempt keeps the note where it is, and tells the two apart.
      await updateItem(item.id, ({ payload }) => ({
        payload: { ...payload, folder: undefined },
      }));
      return null;
    }

    const conflict = status === 409 && data?.note;
    const copyId = newLocalId();
    await updateItem(item.id, ({ payload }) => ({
      // Changed on two devices: both versions are wanted on the server, so the copy
      // goes out as an ordinary create. Otherwise the server has said no, and
      // sending it again is the user's call.
      kind: conflict ? CREATE : HELD,
      noteId: copyId,
      payload: {
        ...payload,
        title: conflict
          ? `${payload.title.slice(0, 180)} (offline edit)`
          : payload.title,
        folder: payload.folder ?? null,
      },
      syncError: conflict
        ? undefined
        : status === 404
          ? "this note was deleted on another device"
          : reasonFrom(response),
      baseUpdatedAt: undefined,
      fromFolder: undefined,
      queuedAt: Date.now(),
    }));
    if (conflict) {
      await syncNoteCaches(owner, { note: await withFolderName(owner, data.note) });
    } else if (status === 404) {
      await syncNoteCaches(owner, { removeId: item.noteId });
    }
    await showLocalState(owner, copyId);
    return conflict ? "copied" : "kept";
  },

  async [DELETE](owner, item) {
    // Nothing of the user's is at stake: the note is still on the server and comes
    // back with the next listing.
    await removeItem(item.id);
    return null;
  },
};

const reasonFrom = (response) =>
  response.data?.message ?? "the server would not accept it";
