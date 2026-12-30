# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Vichar is a multi-tenant notes app split into two independently-deployed packages in one repo. Tenancy is per-user: every note carries an `owner`, and a user can only ever see or modify their own.

- `front/` — React 19 + Vite SPA (deployed to Vercel)
- `server/` — Express 5 + Mongoose REST API

There is no root `package.json` or workspace tooling. Install and run each package separately.

## Commands

```bash
# Backend (from server/)
npm install
npm run dev        # nodemon src/index.js
npm start          # node src/index.js
npm test           # node --test: API integration tests, ephemeral MongoDB

# Frontend (from front/)
npm install
npm run dev        # vite dev server
npm run build      # vite build
npm run preview    # serve the production build
npm run lint       # eslint .
npm run test:a11y  # playwright test: every browser suite, not only accessibility
```

The browser tests mock the API and start their own dev server on port 4173. `tests/offline.spec.js` covers offline and device-only notes; run it after touching `libs/`, `useCachedQuery` or `SyncStatus`.

## Environment

Both packages read env from their own `.env`, which is gitignored.

- `server/.env` — `PORT`, `MONGODB_URI`, `CORS_ORIGIN`, `JWT_SECRET`, `NODE_ENV`, `NOTE_ENCRYPTION_KEY`, `GEMINI_API_KEY`, `GEMINI_MODEL`. The last three are the only optional ones: without `GEMINI_API_KEY` the server still boots and `/api/ai/*` answers `503`, `GEMINI_MODEL` just overrides the default `gemini-2.5-flash`, and without `NOTE_ENCRYPTION_KEY` everything works except creating an encrypted note, which answers `503`. `NOTE_ENCRYPTION_KEY` must decode to exactly 32 bytes (`openssl rand -hex 32`, or base64) — anything else throws rather than being padded or hashed into shape. Changing or losing it makes every existing encrypted note permanently unreadable, so it is the one env value that must be backed up outside `.env` and kept identical across environments sharing a database. `CORS_ORIGIN` must be the frontend's **exact** origin, not a wildcard: `cors` runs with `credentials: true`, and browsers reject `*` on credentialed requests, which silently breaks auth. Missing `JWT_SECRET` exits the process at boot rather than failing per request. `NODE_ENV=production` switches the auth cookie to `Secure` + `SameSite=None`, which is required when the SPA and API are on different domains.
- `front/.env` — `VITE_SERVER_URL`, which must include the `/api` suffix (e.g. `http://localhost:5000/api`) because [axios.js](front/src/libs/axios.js) sets it as `baseURL` and callers request paths like `/notes`. Note the example file lives at `front/src/.env.example` but Vite loads `.env` from `front/`.

## Folder structure

### `server/` — Express API

```
server/
├── .env / .env.example
└── src/
    ├── index.js                      # entry: JWT_SECRET guard → cors(credentials) → rateLimiter → json → cookieParser → mount routers → db().then(listen)
    ├── config/db.js                  # mongoose.connect(MONGODB_URI); process.exit(1) on failure
    ├── libs/
    │   ├── token.js                  # sign/verify JWT + set/clear the httpOnly cookie (single source of cookie flags)
    │   ├── noteCrypto.js             # AES-256-GCM seal/open for note bodies (lazy key, `enc:v1:...` envelope)
    │   └── gemini.js                 # lazy @google/genai client, model id, and the shared HTML output schema
    ├── routes/
    │   ├── authRoutes.js             # POST /signup · /login · /logout · GET /me · PATCH /email · /password · /preferences (last four guarded)
    │   ├── notesRoutes.js            # GET / (?folder=) · POST / · PUT /:id · GET /:id · DELETE /:id
    │   ├── folderRoutes.js           # GET / · POST / · GET /:id · PATCH /:id (rename) · DELETE /:id
    │   └── aiRoutes.js               # POST /grammar · /format
    ├── controllers/
    │   ├── authControllers.js        # signup, login, logout, me, updateEmail, updatePassword, updatePreferences
    │   ├── notesControllers.js       # getAllNotes, createNote, getNoteById, updateNoteById, deleteNoteById
    │   ├── folderControllers.js      # getAllFolders, getFolderById, createFolder, updateFolderById, deleteFolderById
    │   └── aiControllers.js          # fixGrammar, formatNote — one Gemini call each, HTML in / HTML out
    ├── modals/                       # "models", misspelled
    │   ├── user.modal.js             # name/email/password/encryptedNotesEnabled; pre-save bcrypt hash; comparePassword; toPublicJSON
    │   ├── folder.modal.js           # name/owner + unique {owner, name} index under a case-insensitive collation
    │   └── note.modal.js             # title/content/isEncrypted/folder/owner + {owner, createdAt} and {owner, folder, createdAt} indexes
    └── middlewear/                   # "middleware", misspelled
        ├── rateLimiter.js            # 50 req / 15 min per IP, applied app-wide
        ├── aiRateLimiter.js          # 15 req / 15 min per IP, only on /api/ai
        └── protect.js                # verifies the cookie JWT, attaches req.user
```

Flat three-layer flow: route → controller → model. Every controller wraps its body in `try/catch`, logs `Error in <fnName>:`, and returns `500 { message: "Internal server error" }`; validation failures return `400`, missing documents `404`. Follow that shape when adding endpoints. Note `db()` is awaited before `app.listen`, so a bad `MONGODB_URI` means the server never binds a port.

### `front/` — React SPA

```
front/
├── .env                              # VITE_SERVER_URL (example lives at src/.env.example)
├── index.html                        # #root mount point + PWA/iOS meta tags
├── vite.config.js                    # @vitejs/plugin-react + vite-plugin-pwa (manifest, workbox)
├── tailwind.config.js                # daisyUI, themes: forest (dark default) + a contrast-fixed light
├── postcss.config.js · eslint.config.js
├── vercel.json                       # SPA rewrite: /(.*) → /
├── public/                           # icon.svg, pwa-192/512, pwa-maskable-512, apple-touch-icon, favicon-64
└── src/
    ├── main.jsx                      # StrictMode > BrowserRouter > AuthProvider > App, + <Toaster /> + <PWAPrompts />
    ├── App.jsx                       # <Navbar /> + Routes split into GuestRoute / ProtectedRoute groups
    ├── index.css                     # tailwind directives
    ├── context/
    │   ├── auth-context.js           # AuthContext + useAuth hook (separate file to satisfy the fast-refresh lint rule)
    │   └── AuthContext.jsx           # AuthProvider: session state (mirrored to localStorage), signup/login/logout, global 401 interceptor
    ├── hooks/
    │   ├── useCachedQuery.js         # cache-first read of one resource: render the stored copy, then revalidate
    │   ├── useOnline.js              # navigator.onLine + the online/offline events
    │   ├── useSpeechToText.js        # Web Speech API lifecycle: final transcripts out, interim text for preview
    │   └── useTheme.js               # theme preference + the applied theme, via useSyncExternalStore
    ├── pages/
    │   ├── Home.jsx                  # FolderList + GET /notes → NoteCard grid | NotesNotFound | RateLimitUI
    │   ├── FolderPage.jsx            # /folder/:folderId (id or "unfiled") → that folder's notes + rename/delete
    │   ├── CreatePage.jsx            # POST /notes → navigate("/")
    │   ├── NoteDetailPage.jsx        # GET/PUT/DELETE /notes/:id
    │   ├── LoginPage.jsx             # returns the user to the route ProtectedRoute bounced them from
    │   ├── SignupPage.jsx            # name/email/password
    │   └── SettingsPage.jsx          # PATCH /auth/email · /auth/password (both re-verify the current password) · /auth/preferences
    ├── components/
    │   ├── RichTextEditor.jsx        # TipTap editor + toolbar + the two AI buttons + the dictation mic
    │   ├── FolderList.jsx            # home-page folder strip; owns its own fetch + create/rename/delete
    │   ├── FolderCard.jsx            # one folder tile (also renders the "Unfiled" pseudo-folder)
    │   ├── FolderSelect.jsx          # folder picker shared by CreatePage and NoteDetailPage
    │   ├── FolderNameDialog.jsx      # native <dialog> used for both create and rename
    │   ├── ConfirmDialog.jsx         # native <dialog> yes/no prompt; guards every delete
    │   ├── Navbar.jsx                # brand; user name + new note + logout, or log in / sign up
    │   ├── ProtectedRoute.jsx        # <Outlet> guard → /login when signed out
    │   ├── GuestRoute.jsx            # inverse guard → / when already signed in
    │   ├── NoteCard.jsx              # card link to /note/:id; owns its own DELETE + optimistic setNotes
    │   ├── NotesNotFound.jsx         # empty state → /create
    │   ├── RateLimitUI.jsx           # 429 banner
    │   ├── OfflineNotice.jsx         # "nothing cached for this view" state
    │   ├── SyncStatus.jsx            # connectivity bar; owns the outbox flush
    │   └── PWAPrompts.jsx            # service-worker update toast + install banner
    └── libs/
        ├── axios.js                  # shared `api` instance (baseURL = VITE_SERVER_URL, withCredentials)
        ├── idb.js                    # the only IndexedDB plumbing: one db, `entries` + `outbox` stores, fail-soft
        ├── cache.js                  # cached responses keyed by owner + resource, and the note write-through
        ├── outbox.js                 # storage for everything the server lacks: queued writes + device-only notes
        ├── localChanges.js           # lays the outbox over every read; derives any note/folder view from notes:all
        ├── notes.js                  # every note mutation: server + cache, or the queue when offline
        ├── folders.js                # folder API wrappers, the UNFILED sentinel, and reportFolderError
        ├── html.js                   # toEditorHtml / isEmptyHtml / htmlToText for the editor's HTML content
        └── utils.js                  # formatDate
```

Routes are declared in `App.jsx` as two guarded groups: `/login` and `/signup` behind `GuestRoute`, and `/`, `/create`, `/note/:id`, `/folder/:folderId`, `/settings` behind `ProtectedRoute`. There is no data-fetching library — reads go through [useCachedQuery.js](front/src/hooks/useCachedQuery.js) and writes through [libs/notes.js](front/src/libs/notes.js), both of which call the shared `api` instance. `AuthContext` is the only global state. `NoteCard` receives `setNotes` from its page so it can splice a deleted note out of the visible list; that prop-drilled setter is the only cross-component state channel.

## Architecture notes

**Note content is TipTap HTML, not plain text.** `content` is still a plain `String` in Mongo, but it now holds an HTML fragment produced by [RichTextEditor.jsx](front/src/components/RichTextEditor.jsx). Three consequences: never render it with `{note.content}` (run it through `htmlToText` — see [NoteCard.jsx](front/src/components/NoteCard.jsx)); never validate emptiness with `content.trim()`, because an empty document serialises to `<p></p>` (use `isEmptyHtml`); and notes written before the editor existed are plain text, so reads pass them through `toEditorHtml` to keep their line breaks. The tag set the editor round-trips is fixed by the StarterKit extensions it registers, and `ALLOWED_TAGS` in [libs/gemini.js](server/src/libs/gemini.js) mirrors it — widening one without the other means the model emits markup the editor silently drops.

**Folders are flat, and the note owns the relationship.** A folder is just `{name, owner}` — there is no parent ref, so no depth, no cycle checks and no recursion anywhere. A note carries `folder` (nullable; `null` means "unfiled"), and the folder never holds a list of note ids, so moving a note is a one-document write and the two sides cannot disagree about where a note lives. What to preserve:

- **`GET /notes` with no `folder` param returns everything.** Folders narrow the listing, they do not partition it — the home page still shows every note under "All notes", including the ones inside folders. `?folder=<id>` and `?folder=unfiled` narrow it; `unfiled` is a literal the API accepts, and the same string is the `:folderId` route param on the client, so the route value forwards straight into the query.
- **`{folder: null}` matches a missing field in Mongo**, which is why notes written before folders existed show up under Unfiled with no migration.
- **A `folder` value from the client is never trusted.** `resolveFolder` proves the id belongs to the requesting user before it is stored; a foreign or malformed id is a 404. Without that, a note could be filed into a stranger's folder, which would corrupt their note count and confirm the id exists.
- **`updateNoteById` only reassigns a note when the request body actually contains a `folder` key** (`"folder" in req.body`). Reading it unconditionally would dump every note saved by a request that sends only title and content back into Unfiled.
- **Duplicate names are caught by the unique index, not a pre-check.** A read-then-write check has a race two concurrent creates would both pass, so the controllers let the `E11000` write error surface and map it to 409. The index uses a case-insensitive collation, so `Work` and `work` collide; queries that compare names must pass the same collation or the index's view and the query's view disagree.
- **Deleting a folder is refused while it still holds notes** (409, with the count in the message), so a folder delete can never take writing with it. The count is checked before the delete rather than repaired after, keeping it one decision with no half-applied state.
- **Note reads populate `folder` but the API still returns an id.** `toClientNote` flattens the populated document into `folder` (id) plus `folderName` (string). Returning the populated object instead would break saves: the client echoes what it read into the next `PUT`, where `folder` must be an id.

**Encryption is opt-in per note, applied at the storage boundary only.** `CreatePage` has two submit buttons; the encrypted one posts `encrypted: true`, and [notesControllers.js](server/src/controllers/notesControllers.js) seals `content` with AES-256-GCM via [libs/noteCrypto.js](server/src/libs/noteCrypto.js) before `Note.create`, storing the `enc:v1:<iv>:<tag>:<ciphertext>` envelope in the same plain `String` field. Five rules hold this together:

- **The second button only exists for accounts that asked for it.** `encryptedNotesEnabled` on the user (default `false`, so existing accounts start with it off) is toggled from `SettingsPage` through `PATCH /auth/preferences`, rides along on `toPublicJSON`, and gates the button in `CreatePage`. `createNote` re-checks it and answers **403** — hiding a button is not enforcement, and the alternative to refusing would be storing in the clear a note the client asked to encrypt. The flag governs *creating* only: notes already sealed keep decrypting on read and survive edits after the setting is turned off, because every other code path branches on the note's own `isEncrypted`, never on the user's preference. Do not wire it into a read path.
- **Decryption is transparent, so encryption never reaches the API shape.** Every read opens the body before responding, which is why `NoteCard`, `RichTextEditor` and `/api/ai` needed no changes — they only ever see plaintext HTML. Nothing crypto-related exists on the client; the lock icon and badge are driven purely by the `isEncrypted` boolean.
- **`isEncrypted` on the document is the only authority.** Controllers branch on the stored flag, never on sniffing `content` for the prefix, and `updateNoteById` reads it back before saving so an encrypted note stays encrypted whatever the client sends — otherwise an ordinary edit would silently rewrite the body as plaintext. There is deliberately no way to toggle an existing note; add one only by re-encrypting through the same helper.
- **The owner id is the GCM additional authenticated data.** That binds a blob to one user, so a ciphertext moved between rows fails its tag check instead of decrypting. It also means the AAD passed to `decryptContent` must be the same `req.user._id` used to encrypt — this is a second line of defence behind the `owner` query filter, not a replacement for it.
- **A body that will not open is handled differently per route.** `getAllNotes` substitutes a placeholder and sets `decryptError: true` so one bad note does not fail the whole listing; `getNoteById` returns **500 instead of a placeholder**, because that response populates the edit form and a placeholder there would be saved straight back over the ciphertext. Keep that asymmetry — it is the difference between an unreadable note and a destroyed one.

Read the key lazily (as `noteCrypto.js` does), never at module top level: `index.js` calls `dotenv.config()` in its module body, which ESM runs *after* every import has already been evaluated, so a key captured at import time is always `undefined`.

**AI editing is two stateless one-shot Gemini calls.** [aiControllers.js](server/src/controllers/aiControllers.js) sends the note body to `@google/genai` and returns the rewrite; there is no conversation, no history, and nothing persisted — the client decides whether to save. Both actions share one `systemInstruction` preamble and differ only in task and thinking depth (`grammar` proofreads at `ThinkingLevel.MINIMAL`, `format` restructures at `LOW`). `responseMimeType: "application/json"` plus `responseSchema: HTML_RESULT_SCHEMA` is what lets the controller `JSON.parse(response.text)` with no fence-stripping or preamble-trimming. Note that `responseSchema` is Gemini's OpenAPI-flavoured `Schema`, not full JSON Schema — `additionalProperties` and similar keywords are outside the accepted subset, and `type` uses the SDK's `Type` enum.

**Model choice is load-bearing, and the thinking knob is the trap.** `AI_MODEL` is pinned to an exact version (`gemini-3.6-flash`) rather than the `gemini-flash-latest` alias, because the alias rolls forward onto models with a different request surface. Specifically: `gemini-2.5-flash` is closed to new API keys and 404s, and Gemini 3.x **rejects `thinkingConfig.thinkingBudget`** with a 400 `INVALID_ARGUMENT`. `thinkingLevel` is accepted by both 2.5 and 3.x, which is why the controller uses it — a model bump in either direction keeps working. Bump `AI_MODEL` deliberately and re-test; don't switch back to a budget. Both failures come back from the SDK as an `ApiError` with `.status`, and the controller maps 404/400 to a 503 naming the model so a misconfiguration is not disguised as `Internal server error`.

**Two places report an AI refusal, and both return HTTP 200.** `response.promptFeedback.blockReason` covers an input the filters rejected; `candidates[0].finishReason` covers the output — anything other than `STOP` means the reply is unusable. Check both before touching `response.text`, or a blocked request surfaces as a JSON parse error. The controller maps `MAX_TOKENS` → 413 and every other non-`STOP` reason → 422.

**API surface.** `/api/auth` (public, except `GET /me`, `PATCH /email`, `PATCH /password` and `PATCH /preferences`), `/api/notes` and `/api/folders` (fully guarded), and `/api/ai` (guarded + rate-limited). The guard is mounted at the router level in [index.js](server/src/index.js) — `app.use("/api/notes", protect, router)` — so every note route is protected by construction and a newly added route cannot forget it.

**Tenant isolation lives in the query, not in a check.** Every handler in [notesControllers.js](server/src/controllers/notesControllers.js) filters on `owner: req.user._id` — `findOne({ _id: id, owner })`, `findOneAndUpdate`, `findOneAndDelete` — rather than fetching by id and then comparing ownership. Keep that shape: a bare `findById`/`findByIdAndUpdate` in this file is a cross-tenant data leak. Another user's note returns **404, not 403**, so responses never confirm that an id exists.

**Auth flow.** Passwords are hashed by a `pre("save")` hook on the user schema, so assigning `user.password = plaintext` and saving is always correct — never hash at the call site or you will double-hash. `password` is `select: false`, so `login` must ask for it explicitly with `.select("+password")`. Responses go through `toPublicJSON()`, which is the only thing that should ever be sent to the client. Login answers with one message for both unknown email and wrong password, to avoid disclosing which emails are registered.

`updateEmail` and `updatePassword` both re-verify the current password, so a stolen cookie alone cannot take over the account; `updatePreferences` deliberately does not, because it changes nothing about who can get in. It is also the one handler that writes through `findByIdAndUpdate` rather than mutating `req.user` and saving: `protect` loads the user *without* `password`, and calling `.save()` on a document whose `required` field was never selected depends on Mongoose's unselected-path validation rules. A targeted `$set` sidesteps that question. Any new preference belongs on this same endpoint and in `toPublicJSON` — the SPA reads every preference off the session user it already has, so adding one costs no extra request.

**The JWT is an httpOnly cookie, never touched by JS.** [libs/token.js](server/src/libs/token.js) owns signing, verification, and all cookie flags — change cookie behaviour there, not in controllers. Consequences to keep in mind: the server needs `cookieParser` before `protect`, `cors` needs `credentials: true` with an exact origin, and the axios instance needs `withCredentials: true`. Because the token is unreadable from the frontend, the SPA learns its session by calling `GET /auth/me` on boot — there is no client-side token decoding.

**Rate limiting is global and drives UI state.** `express-rate-limit` is applied app-wide in [index.js](server/src/index.js) (50 requests / 15 min per IP). It sits *before* the auth routes, so login and signup attempts consume the same budget as note requests. `/api/ai` adds a second, tighter limiter on top (15 / 15 min) because those requests cost money — the two stack, so 15 is a ceiling, not an extra allowance. `Home` treats HTTP 429 as a first-class state — it flips `isRateLimit` and renders [RateLimitUI.jsx](front/src/components/RateLimitUI.jsx) in place of the note grid; everywhere else a 429 surfaces as a toast. Preserve that 429 branch when touching data-fetching code.

**Session handling on the client is centralised in two places.** `AuthProvider` exposes `checking`, which is true until the boot `GET /auth/me` settles; both route guards must render a spinner while it is true, or a signed-in user gets bounced to `/login` on every refresh. It also installs an axios response interceptor that clears the user on any non-`/auth/` 401, which is what makes an expired cookie redirect to login on its own — so pages should stay silent on 401 rather than showing a "failed to fetch" toast. Note the asymmetry the offline cache depends on: an expired cookie clears the session but *not* the cached notes (entries are owner-scoped, so a re-login finds them warm and another account cannot read them), while an explicit logout wipes both.

**`getAllNotes` returns `200 []` for a user with no notes** (it used to 404 on an empty collection). `Home` distinguishes empty from loading via its `loading` flag, which starts `true` so the empty state does not flash on first paint.

**The SPA is an installable PWA, and the service worker caches the shell only.** [vite-plugin-pwa](front/vite.config.js) generates `manifest.webmanifest` and a Workbox `sw.js` at build time; both exist only in `dist/`, so `npm run dev` runs with a no-op `useRegisterSW` stub and nothing to unregister. Four things hold this together:

- **No API response is ever cached *by the worker*.** Note bodies can be encrypted and every response is scoped to the signed-in user, so a copy in the Cache API would outlive the cookie that authorised it. The precache covers built assets only. Offline reads live in app state instead — see the cache-first section above — so a `runtimeCaching` rule for anything under `VITE_SERVER_URL` is not just unnecessary, it reintroduces the leak that design avoids.
- **`registerType: "prompt"`, never `"autoUpdate"`.** `autoUpdate` reloads the tab the instant a new worker activates, which would throw away whatever is in the TipTap editor. [PWAPrompts.jsx](front/src/components/PWAPrompts.jsx) shows a toast and only calls `updateServiceWorker(true)` on a click.
- **`beforeinstallprompt` must be captured, deferred, and used once.** The event is preventDefault'd so the browser's own infobar does not take over, held in state, and dropped after `prompt()` — a second call on the same event throws. iOS fires it never, so `PWAPrompts` falls back to Share → Add to Home Screen instructions there, detected by platform rather than by browser (every iOS browser is WebKit).
- **iOS reads the `<link rel="apple-touch-icon">` and the `apple-*` meta tags in [index.html](front/index.html), not the manifest.** The status bar is `black` rather than `black-translucent` on purpose: translucent starts the web view at y=0 and the sticky navbar would run under the clock, which needs safe-area insets the layout does not have. Icons are generated from the `forest` palette, and the maskable variant keeps the mark inside the 80% safe circle Android crops to.

`vercel.json`'s catch-all rewrite does not shadow `/sw.js` or `/manifest.webmanifest` — Vercel checks the filesystem before applying rewrites. Any other host needs the same behaviour, or the browser is served `index.html` where it expects the worker and registration fails.

The next three sections are the rules for the offline code. [docs/offline-architecture.md](docs/offline-architecture.md) explains how the parts fit together, and [docs/offline-changes.md](docs/offline-changes.md) why they were built this way.

**Reads are cache-first, and the cache is app state — not the service worker.** [useCachedQuery.js](front/src/hooks/useCachedQuery.js) reads a stored copy from IndexedDB, renders it, and only then decides whether the network is worth asking; inside a 30-second stale window (60 for folders) it is not, which is what stops ordinary navigation from re-requesting lists the user just looked at. The same mechanism is what makes the app work offline. Rules that hold it together:

- **No API response goes into the Cache API, ever.** A cached *response* is replayed to whoever holds the tab next, outliving the cookie that authorised it. An entry in [libs/cache.js](front/src/libs/cache.js) is instead stamped with the owner it was fetched for, only ever read back for that same owner, and destroyed on logout. Adding a `runtimeCaching` rule for `VITE_SERVER_URL` to [vite.config.js](front/vite.config.js) would reintroduce exactly the problem this design avoids.
- **An encrypted note's body is never written to disk.** The plaintext only exists because the server opened it for that one response, and the client has no key to seal it again — so `forStorage` drops it and sets `contentCached: false`. `NoteCard` renders that as locked and `NoteDetailPage` refuses to open the editor, for the same reason `getNoteById` answers 500 rather than sending a placeholder into the edit form: a save over a body we do not have destroys the note. `restoreWithheldContent` is the counterpart — it puts back only content the caller already held in memory, so a cache re-read cannot downgrade a page that has the real thing.
- **Cache keys are the API's own vocabulary.** `notes:<folder>` mirrors `?folder=`, including the literal `unfiled`, so a route param maps to a request and a cache key untranslated. `notes:all` is every note, matching the rule that folders narrow the home listing rather than partitioning it — which is why `listAccepts` puts a new note into `notes:all` unconditionally and into a folder list only when the folder matches.
- **Mutations write through, they do not invalidate.** Dropping the cached lists only works online; a note created with no connection has nothing to refetch from, so `syncNoteCaches` patches every affected list instead. Folder note counts are the deliberate exception — derived data, so that entry is *expired* and recomputed server-side. Expired, never dropped: dropping it offline removes every folder from the UI after the first write.
- **Every read goes through `readResource` / `withLocalChanges`.** The outbox is the authority on unsent and device-only notes, and the cache is not, because the next refresh overwrites it. [localChanges.js](front/src/libs/localChanges.js) therefore merges the outbox over both cached and freshly fetched data; the merge is idempotent because its result is written back. Bypassing it makes local notes vanish on the next fetch. It also derives any single note or folder listing from `notes:all`, which is what makes one visit to the home page enough to read everything offline.
- **A fetch can be out of date on arrival.** `useCachedQuery` waits for a running flush (`whenFlushed`) before asking, and asks once more if `writeCount` moved while the request was in flight. State carries the `scope` it belongs to, so one key's data is never shown or persisted under another.
- **A copy with withheld encrypted bodies is never "fresh".** Otherwise returning to a list within the stale window shows encrypted notes as locked while online.
- **`updatedAt` travels with the data.** `writeEntry` takes the stamp rather than setting it, so re-persisting a copy that was read from cache — or patched optimistically — keeps its real age. Stamping on write would silently extend the stale window every time anything touched the entry.
- **The session is mirrored to localStorage.** The boot `GET /auth/me` is a network call, so offline it fails; treating that as "signed out" would send the user to `/login`, which also needs the network, making the PWA unreachable offline no matter how much was cached. `AuthProvider` therefore seeds `user` from the mirror and only clears it on a 401. A 429, a 5xx or a timeout is not an answer about the session and must not sign anyone out. The mirror holds the same `toPublicJSON` object every page already reads and no token — the httpOnly cookie is still the only thing that authorises anything.

**Notes can be kept on this device only.** `CreatePage`'s "Save to server" checkbox (on by default, because a device-only note has no backup) maps to `saveToServer`. Off, the note is stored in the outbox as `HELD` instead of `CREATE`: same record, but the flush skips it and the pending count ignores it. `publishNote` flips the kind and flushes; there is no path back from the server to device-only. Encryption is server-side, so a device-only note cannot be encrypted. Logout wipes the device, so `Navbar` flushes what it can and then asks before destroying whatever is left, and `deleteFolder` refuses while device-only notes are filed in the folder.

**Note writes survive being offline; folder writes do not.** [libs/notes.js](front/src/libs/notes.js) is the only place a note is created, edited or deleted. With a connection it hits the API and patches the cache; without one — or when the request never reaches the API, whatever `navigator.onLine` says — it patches the cache and appends to the [outbox](front/src/libs/outbox.js), which [SyncStatus.jsx](front/src/components/SyncStatus.jsx) replays on reconnect. What to preserve:

- **Encrypted notes are refused offline, not queued.** Queueing a create or an edit would park the plaintext in IndexedDB until a connection returned, which is the one outcome encryption exists to prevent. The refusal carries `offlineRefusal` and no `response`, so the pages' status branches fall through to its message instead of inventing a server error. A *delete* is fine to queue — no body, no key.
- **Queued writes collapse.** A create then an edit is one create with the newer body; two edits are one update, because the server would only keep the last anyway; deleting a note that never reached the server just drops its queued create. Appending blindly would replay work the user has already superseded.
- **A `local:` id is never sent in a URL.** It is a note the server has never issued an id for, so an edit folds into its pending create *even when online* — that covers the window between reconnecting and the flush completing — and `NoteDetailPage` reads it `cacheOnly`, because a request could only 404.
- **Replay distinguishes retryable from final.** A transport failure, 401, 429 or 5xx says nothing about the item, so the flush stops and keeps the queue intact (403 and 408 count as retryable too). Any other 4xx will say the same thing forever, but **the user's text is never discarded**: the item becomes a `HELD` note carrying `syncError`, so it stops blocking the queue and can be read, fixed and sent again. A 404 with a folder is first retried without the folder. A `DELETE` that 404s is counted as success: the note is gone, which is what was asked.
- **Creates are idempotent.** The local id is sent as `clientId`, unique per owner in Mongo, so a create whose reply was lost returns the existing note (200, not 201) when replayed. Never queue a create without it.
- **Queued edits carry `baseUpdatedAt`.** If the note changed elsewhere since, the server answers 409 with the current note; the client takes that version and saves the offline text as a separate "(offline edit)" note. Direct online saves omit it and stay last-write-wins.
- **Items can change while they are being sent.** `updateItem` bumps `rev`, and `settleItem` only removes an item whose `rev` is the one that was sent — otherwise it becomes the follow-up write still owed. Do not go back to list-then-delete.
- **The flush is never re-run immediately on failure.** `SyncStatus` flushes on mount and on the offline→online transition; a flush that stopped is retried on a timer whose wait doubles up to 5 minutes, or by the retry button. One tab sends at a time, via `navigator.locks`.
- **IndexedDB is treated as optional.** [libs/idb.js](front/src/libs/idb.js) resolves a fallback instead of rejecting, because private windows, storage eviction and locked-down iOS all make it unavailable. A cache that cannot open degrades to no cache, never to a broken app — so no call site handles a storage error.

**Dictation is browser-native, and only finalised speech reaches the document.** [useSpeechToText.js](front/src/hooks/useSpeechToText.js) wraps `window.SpeechRecognition ?? window.webkitSpeechRecognition` in continuous + interim mode and hands the editor nothing but completed phrases; there is no backend route, no dependency and no key, which is the whole reason this feature is free where `/api/ai` is metered. Six rules hold it together:

- **Interim results are preview-only, and that is the point of the hook.** The recogniser rewrites in-progress text as it hears more of a sentence, so anything inserted from it would be words the user never said. Finals go to the caller's `onFinalResult`; interim text is exposed as `interimTranscript` for a muted inline preview and never touches the document. Do not "helpfully" insert it as a placeholder — there is no way to reliably take it back once TipTap has it in the undo stack.
- **`onresult` must start at `event.resultIndex`.** In continuous mode `event.results` keeps growing, so re-reading it from 0 re-commits every sentence already inserted.
- **`onend` is the single place the listening state resets.** Chrome ends recognition on its own after a stretch of silence even with `continuous = true`, so resetting only in `stop()` leaves the button stuck mid-dictation with no live recogniser behind it.
- **Every handler checks it is still the current instance.** A stopped recogniser emits trailing events after a replacement exists, and an unguarded `onend` switches the UI off while the new instance is genuinely listening. Same reason unmount detaches the handlers *before* calling `abort()`.
- **Errors are reported through a callback, not read off state.** The codes repeat — two `no-speech` events set the same value — so an effect watching `error` fires once and then goes quiet. `no-speech` and `aborted` are deliberately silent in the editor: the first fires on any ordinary pause, the second is raised by our own `stop()` and teardown.
- **Recognition is not local, so it is refused offline** (`useOnline`) rather than started and left to hang against the vendor's speech service; it also needs a secure context, which covers `localhost` and the HTTPS deployment but nothing else. An unsupported browser (Firefox) keeps the button visible and toasts, so the toolbar does not silently change shape between browsers. `runAI` stops dictation before it sends, because its reply lands as a whole-document `setContent` that would discard anything spoken meanwhile — and the mic is disabled for the duration, so a still-listening recogniser would have no off switch.

**Frontend conventions.** Rich text via `@tiptap/react` v3 — note that `useEditor` does **not** re-render on every transaction in v3, so toolbar active states must come from `useEditorState`, and the editor is uncontrolled: `value` is only pushed in via `setContent` when it differs from `editor.getHTML()`, or the caret jumps on every keystroke. Editor content is styled with the `prose` classes from `@tailwindcss/typography`. Routing via `react-router` v7 (`Routes` in [App.jsx](front/src/App.jsx), `BrowserRouter` in [main.jsx](front/src/main.jsx)); `vercel.json` rewrites all paths to `/` for SPA deep links. Toasts via `react-hot-toast` (single `<Toaster />` at the root). Destructive actions confirm through [ConfirmDialog.jsx](front/src/components/ConfirmDialog.jsx), never `window.confirm` — the native prompt blocks the tab, ignores the theme, and renders as a bare system sheet in the installed PWA. It is a native `<dialog>` for the same reason `FolderNameDialog` is, and it awaits `onConfirm` so a slow delete spins inside the dialog rather than behind it. Two things it demands of callers: inside a card that is itself a `<Link>` (`NoteCard`) the dialog must be a **sibling** of the anchor, or clicking Cancel bubbles out and navigates; and a check that would refuse the action outright — `requireConnection` on the folder pages — belongs *before* the prompt, so the user is never asked to confirm something that was never going to run. Icons from `lucide-react`. Styling is Tailwind + daisyUI with two themes, `forest` (dark, the default) and a customised `light` — use daisyUI semantic classes (`text-primary`, `base-content`, `bg-primary/10`) rather than raw colors, or a light-theme user gets unreadable text.

**Theme is a per-device preference in localStorage, not an account setting.** [libs/theme.js](front/src/libs/theme.js) stores `system | forest | light` under `vichar:theme`; `system` is never a daisyUI theme, it resolves to `light` or `forest` from `prefers-color-scheme` and follows the OS live. It is deliberately not on `/auth/preferences`: it must apply on `/login` before anyone is signed in, and a phone and a desktop reasonably differ. An inline script in [index.html](front/index.html) sets `data-theme` and the `theme-color` meta before first paint (no flash of forest) — it repeats `libs/theme.js`'s resolve logic, so change both together. Things that depend on this: the stock daisyUI `light` fails WCAG AA for error, warning and dimmed `text-base-content/NN` on white, so `tailwind.config.js` overrides those three — do not use `text-base-content/50` or lower for real text, and re-run the axe suite (`tests/theme.spec.js` scans the light theme) after touching palette values; the editor's `prose-invert` applies only under `data-theme=forest`; the manifest `theme_color` stays static (`#171212`) because a manifest cannot follow a per-device choice.

Note the misspelled directories `server/src/modals/` (models) and `server/src/middlewear/` (middleware) — match the existing spelling in imports.

**Notes created before auth existed have no `owner`** and are therefore invisible to every user; `owner` is `required`, so they also cannot be saved through the API again. Delete them directly in Mongo if they get in the way.
