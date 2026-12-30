# Offline architecture

How Vichar keeps working without a connection, how changes reach the server
later, and how notes can stay on one device. For why it was built this way and
what changed, see [offline-changes.md](offline-changes.md). The rules to follow
when editing this code are in [CLAUDE.md](../CLAUDE.md).

## What the user gets

| Action | Online | Offline, or the server cannot be reached |
|---|---|---|
| Read notes and folders | Saved copy first, then refreshed | Saved copy, for as long as needed |
| Read an encrypted note | Yes | Title only; the body is never stored on the device |
| Create, edit or delete a note | Sent straight away | Stored on the device, sent later |
| Create or edit an encrypted note | Yes | Refused with a message |
| Delete an encrypted note | Yes | Stored on the device, sent later |
| Create, rename or delete a folder | Yes | Refused with a message |
| Create or edit a device-only note | Stays on the device | Stays on the device |
| AI editing, dictation | Yes | Not available |

One visit to the app while online is enough to read every unencrypted note
offline, including notes that were never opened.

## The parts

```mermaid
flowchart TD
    Pages["Pages and components"]
    Query["useCachedQuery<br/>all reads"]
    Notes["libs/notes.js<br/>all note writes, and the sync"]
    Local["libs/localChanges.js<br/>adds unsent changes to every read"]
    Entries[("entries<br/>saved server responses")]
    Outbox[("outbox<br/>everything the server lacks")]
    Sync["SyncStatus<br/>decides when to sync"]
    API["API server"]

    Pages --> Query
    Pages --> Notes
    Query --> Local
    Local --> Entries
    Local --> Outbox
    Query --> API
    Notes --> Entries
    Notes --> Outbox
    Notes --> API
    Sync --> Notes
```

| File in `front/src/` | Job |
|---|---|
| `libs/idb.js` | Opens IndexedDB. If storage is unavailable, reads return a fallback instead of an error. |
| `libs/cache.js` | The `entries` store: saved responses, marked with their owner and age. |
| `libs/outbox.js` | The `outbox` store: unsent changes and device-only notes. Storage only, no requests. |
| `libs/localChanges.js` | Combines the two stores into what the user should see. |
| `libs/notes.js` | The only place a note is created, edited, deleted or synced. |
| `hooks/useCachedQuery.js` | Shows the saved copy, then refreshes it if needed. |
| `components/SyncStatus.jsx` | The status bar. Starts syncs, schedules retries and downloads the full offline copy. |
| `context/AuthContext.jsx` | Keeps the user signed in offline. |

The service worker stores only the app's own files, never API responses.

## What is stored on the device

**`entries`** holds copies of server responses. A refresh can replace any of
them, so nothing that exists only on this device may rely on this store.

| Name | Content |
|---|---|
| `notes:all` | Every note, with its text. Any folder list or single note can be built from it. |
| `notes:<folder id>`, `notes:unfiled` | One folder's notes |
| `note:<id>` | One note |
| `folders` | Folders and their note counts |

**`outbox`** holds what the server does not have. Each item has one of four kinds:

| Kind | Meaning |
|---|---|
| `note:create` | A new note waiting to be sent |
| `note:update` | An edit waiting to be sent |
| `note:delete` | A delete waiting to be sent |
| `note:held` | A device-only note. Never sent until the user asks. |

Other fields on an item:

- `noteId`: the server's id, or `local:<uuid>` for a note the server has not
  seen. A local id is never used in a request URL.
- `rev`: goes up on every change, so the sync can tell that an item was edited
  while it was being sent.
- `baseUpdatedAt`: the version of the note an edit started from.
- `fromFolder`: the folder the server still has the note in, used to correct
  folder counts.
- `syncError`: why the server refused the note.

**`localStorage`** holds the signed-in user's public profile, so the app can open
offline. It holds no token.

Logging out or deleting the account clears both stores. An expired login does
not: the data stays, and only the same user can see it after signing in again.

## Reading

1. `readResource` takes the newer of the resource's own copy and the one built
   from `notes:all`.
2. `withLocalChanges` applies the outbox: adds unsent and device-only notes,
   applies queued edits, hides queued deletes and corrects folder counts.
3. The page shows the result immediately.
4. If the copy is older than 30 seconds (60 for folders) and there is a
   connection, the page asks the server and applies step 2 to the reply as well.

Two cases need extra care:

- **A reply can already be out of date when it arrives.** The hook waits for a
  running sync before asking, and asks once more if a note was written while the
  request was under way.
- **A saved copy with a missing encrypted body is never treated as fresh.**
  Otherwise encrypted notes would look locked while online.

Four seconds after the app opens or reconnects, `warmOfflineCopy` downloads all
notes and folders unless the saved copy is under five minutes old. This covers
someone who opens a single note and then goes offline. It also asks the browser
not to clear the app's storage.

## Writing

With a connection, a write goes straight to the server and the saved copies are
updated from the reply. It goes to the outbox instead when:

- the browser reports that it is offline, or
- the request gets no reply within 15 seconds, fails to connect, or gets a
  `502`, `503` or `504`.

Encrypted creates and edits are the exception. They are never put in the outbox,
because that would store their text unencrypted.

Queued changes are combined, so only the final result is sent:

- create, then edit: one create with the newer text
- edit, then edit: one edit
- edit, then delete: one delete
- create, then delete: nothing is sent

## Syncing

`SyncStatus` starts a sync when the app opens, when the connection returns, when
the user presses **retry**, and on a timer while changes are waiting. The first
timer is 15 seconds. After a sync that could not finish, the wait is 30 seconds
and doubles each time, up to 5 minutes. Only one browser tab syncs at a time.

Items are sent one by one, oldest first:

| Server's answer | What happens |
|---|---|
| Success | The item is removed. If it was edited while being sent, the newer text is sent next. |
| No reply, `401`, `403`, `408`, `425`, `429`, `5xx` | The sync stops, everything is kept, and it is tried again later. |
| `404` for a note with a folder | Tried again without the folder, which may have been deleted. |
| `409` on an edit | The note changed on another device. The server's version is kept, and the offline text is sent as a new note titled "… (offline edit)". |
| `404` on a delete | Counts as success; the note is already gone. |
| Any other refusal of a delete | The delete is dropped, and the note comes back with the next refresh. |
| Any other refusal of a create or edit | The text is kept as a device-only note that shows the reason. |

No text the user wrote is thrown away by a sync.

## Device-only notes

The create page has a **Save to server** checkbox, ticked by default because a
device-only note has no backup.

```mermaid
stateDiagram-v2
    state "Device only (note:held)" as Held
    state "Waiting to sync (note:create)" as Waiting
    state "On the server" as Saved
    [*] --> Held: created with the box unticked
    [*] --> Waiting: created offline with the box ticked
    [*] --> Saved: created online with the box ticked
    Held --> Waiting: Save to server
    Waiting --> Saved: sync succeeds
    Waiting --> Held: server refuses the note
```

- The note is marked "this device" on its card, or "not synced" with the reason
  if the server refused it.
- **Save to server** is on the card and on the note page. Offline, it takes
  effect at the next connection.
- A note already on the server cannot be turned back into a device-only note.
- A device-only note cannot be encrypted, because encryption happens on the
  server.
- Logging out first sends what it can. If anything is left, it asks before
  deleting it.
- A folder cannot be deleted while it holds device-only or unsent notes.

## What the server does

Two optional request fields make syncing safe. The
[API reference](api-reference.md#notes-and-folders) has the details.

- **`clientId` on `POST /notes`** is the note's local id. If the reply to a create
  is lost and it is sent again, the server returns the existing note with `200`
  instead of making a second one. A unique index on `owner` and `clientId`
  enforces this even when two requests arrive together.
- **`baseUpdatedAt` on `PUT /notes/:id`** is the version the edit started from. If
  the note's title or text has changed since, the server returns `409` with the
  current note. Only queued edits send it. An edit saved while online does not,
  so there the last save wins.

## Limits

- **Logins last 7 days.** After a longer time offline, the first sync fails with
  `401` and the user has to log in again. Their queued notes are then sent.
- **The API allows 50 requests per 15 minutes per IP address**, and each queued
  change uses at least one. A long queue pauses at the limit and continues by
  itself later.
- **Safari can delete a website's saved data after about a week without use.** This
  is Safari's own policy and has not been tested here. Installing the app to the
  home screen avoids it.
- **Storage can be unavailable**, for example in some private windows. The app then
  works online only, and says so instead of claiming an offline note was saved.
- **Text on the device is not encrypted.** Anyone who can use the browser profile
  can read it. Bodies of encrypted notes are not stored at all.

## Testing

```bash
cd server && npm test                                # API, including both sync fields
cd front && npx playwright test offline.spec.js      # offline and device-only notes
```

The browser tests use a simulated API and the dev server, which has no service
worker. To try a real offline reload, use a production build:

```bash
cd front && npm run build && npm run preview
```

The preview runs on port 4173, so set `CORS_ORIGIN=http://localhost:4173` in
`server/.env` for that run. Open the app, wait a few seconds, then stop the
connection and reload.
