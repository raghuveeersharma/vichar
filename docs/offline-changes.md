# Offline mode: plan and changes

Why offline mode was reworked, what was decided, and what changed. For how it
works now, see [offline-architecture.md](offline-architecture.md).

**Status:** finished and merged to `master` in pull request #24.

## Goal

1. After all notes have loaded once, the app works offline for many days from
   data saved on the device.
2. Notes created offline stay on the device and are sent when the connection
   returns.
3. When creating a note, the user chooses whether it is saved on the server. If
   not, it stays on the device until they press a button to save it there.

## Problems found

The app already had a saved copy of notes and a queue for offline changes, but
both could lose data.

| Problem | Cause | Fix |
|---|---|---|
| Only notes that had been opened could be read offline | Each note was saved only when its page was opened | Any note or folder list is built from the full list |
| Folders disappeared after the first offline note | Every write deleted the saved folder list | The list is marked out of date and kept |
| A note the server refused was deleted | The sync dropped refused items | It is kept as a device-only note with the reason |
| A note that had just synced could vanish | A list requested before the sync finished replaced the newer one | Reads wait for the sync, and unsent changes are added to every reply |
| Saving failed when Wi-Fi was on but the server was unreachable | Only the browser's online flag was checked | A request that never reaches the server is queued |
| A note could be created twice | A create was repeated after its reply was lost | Creates carry a `clientId` |
| An offline edit overwrote a newer edit from another device | The server could not tell which version was edited | Edits carry `baseUpdatedAt`, and a conflict makes a separate copy |
| An edit made during a sync could be lost | The item was removed even if it had changed since it was sent | Items carry a `rev` that is checked before removal |
| A stopped sync waited for a reconnect or a click | There was no automatic retry | Retries run on a timer with growing waits |
| A rate limit or server error at startup signed the user out | Any error reply was treated as "signed out" | Only a `401` signs the user out |
| Logging out silently deleted unsent notes | Logout clears the device without checking | It syncs first, then asks |
| Encrypted notes could look locked while online | The saved copy, which has no body, was treated as fresh | Such a copy is always refreshed |

## Decisions

| Decision | Reason |
|---|---|
| Keep device-only notes in the outbox, not the saved copy | A refresh overwrites the saved copy and never touches the outbox. Saving to the server is then only a change of kind. |
| Tick **Save to server** by default | A device-only note has no backup. |
| On a conflict, keep both versions | Choosing one would lose text without the user knowing. |
| Do not queue encrypted notes | Their text would be stored unencrypted on the device. |
| Do not queue folder changes | Not part of the goal. Notes were the data at risk. |
| Allow notes to go from device to server only | The request was for saving to the server later, not for removing notes from it. |

## Plan and commits

The work was done in five steps, one commit each. The server came first because
the client relies on it.

1. **Server support for safe syncing** (`5605600`):
   `clientId`, `baseUpdatedAt`, the unique index and API tests.
   Main files: `notesControllers.js`, `note.modal.js`.
2. **Offline storage and sync** (`6815c2d`):
   unsent changes added to every read, full offline copy, new sync rules and
   automatic retry.
   Main files: `localChanges.js` (new), `notes.js`, `outbox.js`, `cache.js`,
   `useCachedQuery.js`, `SyncStatus.jsx`.
3. **Sessions and logout** (`ee03a70`):
   sign out only on `401`, and warn before logout deletes notes.
   Main files: `AuthContext.jsx`, `Navbar.jsx`.
4. **Device-only notes** (`2b69324`):
   the checkbox, the badges and the **Save to server** buttons.
   Main files: `CreatePage.jsx`, `NoteCard.jsx`, `NoteDetailPage.jsx`.
5. **Tests and docs** (`38e47b0`):
   `offline.spec.js` (17 tests), two accessibility tests, `CLAUDE.md` and
   `README.md`.

## How it was checked

On the final code, all 19 API tests and all 40 browser tests passed, along with
lint and the production build.

The production build was also run once against the real API code with a temporary
database. These cases passed:

- opening the app offline with the clock moved ten days ahead
- two tabs reconnecting at the same time, without creating a duplicate
- a device-only note staying out of the database until it was saved to the server
- a login that expired while offline, followed by a new login and a sync

That last check used a temporary script that is not in the repository, so CI does
not repeat it. Nothing has been tested on a real phone.

## Deploying

- **Deploy the API before the frontend.** An older API ignores the two new fields,
  so the app would still work but could create duplicates and overwrite newer
  edits.
- **The API creates the new index when it starts.** Existing notes have no
  `clientId`, so they need no migration. Confirm that the unique
  `owner` + `clientId` index exists on the notes collection.
- **Rolling back the API** brings back the risks above but does not affect stored
  notes.
- **Before rolling back the frontend**, know that the old version does not
  understand device-only notes. A sync there removes them from the device without
  sending them.

## Not included

- Creating, renaming or deleting folders offline.
- Reading encrypted notes offline.
- Turning a server note back into a device-only note.
- A higher request limit for syncing long queues.
- Automated tests of the service worker, or tests on real devices. See
  [TODO.md](../TODO.md).
