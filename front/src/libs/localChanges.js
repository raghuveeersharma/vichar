import api from "./axios";
import {
  FOLDERS,
  NOTES_ALL,
  isNoteList,
  isSingleNote,
  listAccepts,
  noteKey,
  publishEntry,
  readEntry,
  writeCount,
} from "./cache";
import { fetchFolders } from "./folders";
import { requestPersistence } from "./idb";
import { CREATE, DELETE, HELD, UPDATE, isLocalId, listQueue } from "./outbox";

// Lays what only this device knows over what the server said.
//
// The outbox is the authority on unsent and device-only notes; the read cache is
// the authority on nothing, because the next refresh replaces it. So every read —
// off disk or fresh from the API — passes through here, and a listing that predates
// a local change cannot make that change disappear. Applying it twice gives the same
// result as once, which matters because the merged view is itself written back.

const isUnsaved = (item) => item.kind === HELD || item.kind === CREATE;

function relabel(note, folders) {
  const match = folders.find((f) => f._id === note.folder);
  return { ...note, folderName: match?.name };
}

/** A note that exists only in the outbox, in the shape the API would send. */
export function noteFromItem(item, folders = []) {
  const { title, content, folder } = item.payload;
  const stamp = new Date(item.queuedAt).toISOString();
  return relabel(
    {
      _id: item.noteId,
      title,
      content,
      folder: folder ?? null,
      isEncrypted: false,
      owner: item.owner,
      createdAt: stamp,
      updatedAt: stamp,
      ...(item.kind === HELD
        ? { localOnly: true, syncError: item.syncError }
        : { pending: true }),
    },
    folders
  );
}

function applyEdit(note, item, folders) {
  // `pending` is stored with the cached copy, so it has to be cleared once the edit
  // behind it is no longer queued.
  const { pending: _pending, ...saved } = note;
  if (!item) return saved;
  const { title, content, folder } = item.payload;
  const edited = { ...saved, title, content, pending: true };
  return folder === undefined ? edited : relabel({ ...edited, folder }, folders);
}

function mergeList(name, list, queue, folders) {
  const edits = new Map();
  const deleted = new Set();
  for (const item of queue) {
    if (item.kind === UPDATE) edits.set(item.noteId, item);
    if (item.kind === DELETE || item.discarded) deleted.add(item.noteId);
  }
  const saved = list
    .filter(
      (note) =>
        !isLocalId(note._id) &&
        !deleted.has(note._id) &&
        !deleted.has(note.clientId)
    )
    .map((note) => applyEdit(note, edits.get(note._id), folders));
  // A create that reached the server but whose reply was lost is in both places
  // until it is replayed. The server's copy wins.
  const landed = new Set(list.map((note) => note.clientId).filter(Boolean));
  const local = queue
    .filter((i) => isUnsaved(i) && !i.discarded && !landed.has(i.noteId))
    .map((item) => noteFromItem(item, folders));

  return [...local, ...saved]
    .filter((note) => listAccepts(name, note))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

function mergeFolders(data, queue) {
  // `serverCount` keeps the API's own number next to the adjusted one, so merging
  // an already merged listing starts from the right place.
  const delta = new Map();
  const add = (folder, n) => {
    const key = folder ?? null;
    delta.set(key, (delta.get(key) ?? 0) + n);
  };
  for (const item of queue) {
    if (item.discarded) continue;
    if (isUnsaved(item)) add(item.payload.folder, 1);
    if (item.fromFolder === undefined) continue;
    if (item.kind === DELETE) add(item.fromFolder, -1);
    if (item.kind === UPDATE && item.payload.folder !== undefined) {
      add(item.fromFolder, -1);
      add(item.payload.folder, 1);
    }
  }
  const adjust = (count = 0, folder) =>
    Math.max(0, count + (delta.get(folder) ?? 0));
  const serverUnfiled = data.serverUnfiledCount ?? data.unfiledCount;
  return {
    ...data,
    serverUnfiledCount: serverUnfiled,
    unfiledCount: adjust(serverUnfiled, null),
    folders: (data.folders ?? []).map((folder) => {
      const serverCount = folder.serverCount ?? folder.noteCount;
      return { ...folder, serverCount, noteCount: adjust(serverCount, folder._id) };
    }),
  };
}

/** `data` for the resource `name`, with this device's unsent changes applied. */
export async function withLocalChanges(owner, name, data) {
  const queue = await listQueue(owner);
  if (name === FOLDERS) return data && mergeFolders(data, queue);

  const folders = queue.length
    ? ((await readEntry(owner, FOLDERS))?.data?.folders ?? [])
    : [];
  if (isNoteList(name)) {
    return Array.isArray(data) ? mergeList(name, data, queue, folders) : data;
  }
  if (isSingleNote(name)) {
    const mine = queue.filter((item) => noteKey(item.noteId) === name);
    if (mine.some((item) => item.kind === DELETE || item.discarded)) return null;
    const unsaved = mine.find(isUnsaved);
    if (unsaved) return noteFromItem(unsaved, folders);
    // A local id with nothing behind it has been sent and replaced since.
    if (!data || isLocalId(data._id)) return null;
    return applyEdit(data, mine.find((item) => item.kind === UPDATE), folders);
  }
  return data;
}

// The full listing carries every note's body, so it can stand in for any folder's
// listing and for any single note. That is what makes one visit to the home page
// enough to read everything offline, not just what was opened.
async function fromFullListing(owner, name) {
  if (name === NOTES_ALL || !(isNoteList(name) || isSingleNote(name))) return null;
  const all = await readEntry(owner, NOTES_ALL);
  if (!Array.isArray(all?.data)) return null;
  const data = isNoteList(name)
    ? all.data.filter((note) => listAccepts(name, note))
    : all.data.find((note) => noteKey(note._id) === name);
  return data ? { data, updatedAt: all.updatedAt } : null;
}

/**
 * `{ data, updatedAt }` for a resource as this device should show it, or null when
 * there is nothing to show. Takes the newer of its own copy and the full listing's.
 */
export async function readResource(owner, name) {
  const own = await readEntry(owner, name);
  const derived = await fromFullListing(owner, name);
  const entry =
    derived && (!own || derived.updatedAt > own.updatedAt) ? derived : own;

  if (entry) {
    const data = await withLocalChanges(owner, name, entry.data);
    return data ? { data, updatedAt: entry.updatedAt } : null;
  }
  // Nothing was ever fetched, but notes written here can still be shown. Dated at
  // zero so it is never mistaken for a complete, recent copy.
  const local = await withLocalChanges(owner, name, isNoteList(name) ? [] : null);
  return local && (!Array.isArray(local) || local.length)
    ? { data: local, updatedAt: 0 }
    : null;
}

// ---------------------------------------------------------------------------
// Offline readiness
// ---------------------------------------------------------------------------

const WARM_AGE = 5 * 60_000;

/**
 * Makes sure this device holds a full copy of the notes and folders, whichever page
 * the user happened to open. Without it, someone who lands on a note or on /create
 * and then loses their connection has only that page. Costs nothing when the home
 * page has loaded recently. `isCurrent` guards against writing a user's notes back
 * to disk after they have logged out.
 */
export async function warmOfflineCopy(owner, isCurrent) {
  await requestPersistence();
  const resources = [
    [NOTES_ALL, () => api.get("/notes").then((res) => res.data)],
    [FOLDERS, fetchFolders],
  ];
  for (const [name, fetcher] of resources) {
    const entry = await readEntry(owner, name);
    if (entry && Date.now() - entry.updatedAt < WARM_AGE) continue;
    const before = writeCount();
    const data = await withLocalChanges(owner, name, await fetcher());
    // A note saved meanwhile may be missing from this response. Leave it for the
    // next page load rather than store a listing that is already wrong.
    if (!isCurrent() || writeCount() !== before) return;
    await publishEntry(owner, name, data);
  }
}
