# Private Sessions — Milestone 3 Specification (v1)

Extends `specs/private-sessions.md` (M1) and `specs/private-sessions-m2.md` (M2). All M1 and M2 behavior and
tests remain valid and unchanged. This document is the only source of truth for the M3 black-box tests.

M3 has two themes:

1. **Key rotation**: rotate a private session's data encryption key (DEK), re-encrypting every stored record under
   the new key atomically.
2. **Sync/share isolation**: verify private sessions never reach the regular session, transfer/export, search/FTS,
   space sync, or event surfaces.

---

## 1. Service addition: `rotate` (`@opencode/core/session/private`)

New input type:

```ts
export interface RotateInput {
  readonly sessionID: string
  readonly password: string
  readonly newPassword?: string
  readonly kdf?: Partial<KdfParams>
  readonly salt?: Uint8Array
  readonly recoveryCode?: string
}
```

`Interface` addition:

```ts
rotate(
  input: RotateInput,
): Effect.Effect<
  Summary,
  NotFoundError | InvalidPasswordError | InvalidInputError | CorruptError | InvalidRecoveryCodeError
>
```

### 1.1 Validation order and errors

`rotate` validates and fails in this order:

1. Unknown session id -> `PrivateSession.NotFoundError { sessionID }`.
2. Stored primary key slot is malformed -> `PrivateSession.CorruptError { sessionID }`.
3. `password` does not open the current primary key slot, including an empty password ->
   `PrivateSession.InvalidPasswordError { sessionID }`.
4. `newPassword` is provided but is not a non-empty string -> `PrivateSession.InvalidInputError { message }`.
5. Invalid `kdf` (any of the resolved `{ ...Vault.KDF_DEFAULTS, ...kdf }` values is not a positive integer) or invalid
   `salt` (provided and not 16 bytes) -> `PrivateSession.InvalidInputError { message }`.
6. Decrypting/validating the stored metadata, any message envelope, or any blob metadata/content envelope fails ->
   `PrivateSession.CorruptError { sessionID }`.
7. A recovery row exists and `recoveryCode` is provided, but the recovery key slot is malformed ->
   `PrivateSession.CorruptError { sessionID }`; or the recovery code does not open it ->
   `PrivateSession.InvalidRecoveryCodeError { sessionID }`.

Every failure leaves the database byte-for-byte unchanged in the private tables (`private_session`,
`private_session_message`, `private_session_blob`, `private_session_recovery`).

### 1.2 Behavior

- Generates a **new** 32-byte random DEK (different from the old one) and a new primary key slot wrapping it:
  - password: `newPassword` when provided, otherwise the existing `password`;
  - KDF params: `{ ...Vault.KDF_DEFAULTS, ...kdf }` when `kdf` is provided, otherwise the current primary key slot's
    `params`;
  - salt: `salt` when provided, otherwise a fresh random 16-byte salt.
- Re-seals the session metadata and **every** message and blob (both blob metadata and blob content) with the new DEK,
  using the same AAD helpers and plaintext content as before:
  - metadata: `Vault.aad.metadata(sessionID)`
  - message: `Vault.aad.message(sessionID, messageID)`
  - blob metadata: `Vault.aad.blobMetadata(sessionID, blobID)`
  - blob content: `Vault.aad.blobContent(sessionID, blobID)`
- Ids, sequence numbers, day, message text/times/metadata and blob info/bytes are preserved.
- Recovery row handling:
  - If a recovery row exists **and** `recoveryCode` is provided (and valid), the recovery key slot is replaced by a new
    key slot wrapping the **new** DEK with the same recovery code (using the old recovery slot's KDF params and a fresh
    random salt). The same recovery code remains usable.
  - If a recovery row exists and `recoveryCode` is **not** provided, the recovery row is deleted. The old recovery
    code stops working (`recover` -> `InvalidRecoveryCodeError`).
  - If no recovery row exists, `rotate` creates none even when `recoveryCode` is provided.
- All four table updates (session key slot + metadata, every message envelope, every blob metadata/content, recovery
  row update/delete) happen in one SQLite transaction.
- Clears/zeroes any in-memory key for the session: after a successful `rotate`, the session is **locked** in this
  service instance (`isUnlocked` is false, `metadata` fails `LockedError`), even if it was unlocked before.
- Returns exactly `{ id: sessionID, day, unlocked: false }`.
- The old DEK can no longer decrypt the stored metadata, messages or blobs after a successful rotation.

---

## 2. Sync/share isolation requirements

Private sessions live only in the `private_session*` tables. The regular session surfaces must never expose them,
their metadata, their message text, their blobs, or their markers:

- `Session.Service.get(privateID)` fails with `Session.NotFoundError { sessionID: privateID }`.
- `Session.Service.list()` (and `Session.Service.list({ search: privateTitleMarker })`) never contains the private
  session id.
- `SessionTransfer.Service.export({ sessionID: privateID })` fails with `Session.NotFoundError { sessionID: privateID }`
  and leaks none of the private markers.
- `SessionSearchIndex.ensure(db)` followed by draining `SessionSearchIndex.buildChunk(db)` never indexes private
  data: `SessionSearch.Service.search({ query: marker })` returns `{ items: [] }` for the private title, message text
  and blob name markers; `SessionSearch.Service.read({ sessionID: privateID })` fails with
  `SessionSearch.SessionNotFoundError { sessionID: privateID }`; `session_search_document` has no row whose
  `session_id` is the private session id.
- `SpaceTable` (`space`) has no row containing the private session id or any private marker; private operations write
  no space/sync rows.
- `EventTable` (`event`) has no row with `aggregate_id === privateID` and no row whose serialized `data` contains any
  private marker; private operations publish no durable events.
- `SessionTable`, `SessionMessageTable` and `SessionPartTable` contain no row with the private session id.

---

## 3. Test harness

All M3 tests use `it.effect` from `./lib/effect` (which provides `TestClock`) and `tmpdirScoped` from
`./fixture/tmpdir`. Use fast KDF everywhere: `const kdf = { memory: 1024, passes: 1, parallelism: 1 }`.

### 3.1 Rotation test harness

Same as M1/M2:

```ts
const app = (dir: string) =>
  AppNodeBuilder.build(LayerNode.group([PrivateSession.node, Database.node]), [
    Global.node.replace(Global.layerWith({ data: path.join(dir, "data"), config: path.join(dir, "config") })),
    Database.node.replace(Database.configured({ path: path.join(dir, "data", "opencode.db") })),
  ])
```

Useful public helpers for assertions:

- `Vault.unwrapKeySlot(sessionID, keySlot, password)` returns the raw DEK `Uint8Array`.
- `Vault.open(dek, Vault.aad.metadata(sessionID), envelope)` throws `Vault.PasswordError` when `dek` is wrong.
- `export` works while locked, so it can snapshot the whole ciphertext state before and after a failed `rotate`.

### 3.2 Isolation test harness

```ts
const app = (dir: string) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionInbox.node,
      Session.node,
      SessionTransfer.node,
      SessionSearch.node,
      PrivateSession.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Project.node.replace(globalProjectNode), // from "./lib/project"
      LocationServiceMap.node.replace(promptLocationNode), // from "./fixture/prompt-location"
      SessionExecution.node.replace(SessionExecution.noopLayer),
      Environments.node.replace(
        Layer.mock(Environments.Service, { availability: () => Effect.succeed({ _tag: "Cold" }) }),
      ),
      Global.node.replace(Global.layerWith({ data: path.join(dir, "data"), config: path.join(dir, "config") })),
      Database.node.replace(Database.configured({ path: path.join(dir, "data", "opencode.db") })),
    ],
  )
```

Imports used by the isolation tests:

```ts
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environments } from "@opencode/core/environments"
import { EventTable } from "@opencode/core/event/sql"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Project } from "@opencode/core/project"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { PrivateSession } from "@opencode/core/session/private"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionSearch } from "@opencode/core/session/search"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { SpaceTable } from "@opencode/core/space/sql"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer } from "effect"
import { it } from "./lib/effect"
import { tmpdirScoped } from "./fixture/tmpdir"
import { promptLocationNode } from "./fixture/prompt-location"
import { globalProjectNode } from "./lib/project"
```

Drizzle query builders are Effect-based: execute with `yield* db.select().from(...).all()` / `.get()` and
`yield* db.insert(...).values(...).run()`; never `await` them.

---

## 4. Required test files

### 4.1 `packages/core/test/private-sessions-m3-rotate.test.ts`

At least these cases (15-25 tests):

1. `rotate` on an unknown session -> `NotFoundError { sessionID }`.
2. `rotate` with wrong password and with empty password -> `InvalidPasswordError { sessionID }`, state unchanged (old
   password still unlocks and messages/blobs still readable).
3. `rotate` on a session with metadata, messages (including one with message metadata) and blobs (text bytes with
   explicit id plus binary bytes 0..255 with name/mime/metadata) returns the exact summary
   `{ id, day, unlocked: false }` and locks an unlocked session (`isUnlocked` false, `metadata` -> `LockedError`).
4. After rotation, unlocking with the same password yields identical metadata, messages, blob infos and exact blob
   bytes; message/blob ids and seqs are unchanged.
5. The DEK actually changed: the old exported `keySlot` unwraps to an old DEK that differs from the new exported
   `keySlot`'s DEK, and `Vault.open(oldDek, Vault.aad.metadata(id), newBundle.metadata)` throws `Vault.PasswordError`;
   metadata/message/blob envelope ciphertexts differ from the old bundle.
6. `rotate` with `newPassword` changes the password: old password fails `InvalidPasswordError`, new password unlocks
   with all data intact; `rotate` without `newPassword` keeps the password working.
7. `rotate` with explicit `kdf` and 16-byte `salt` writes those params/salt to the new primary key slot; with `kdf` and
   `salt` omitted it keeps the current primary key slot's params and uses a fresh salt (different from before).
8. `rotate` works while the session is locked and still returns a locked session; it also works while unlocked and
   drops the keyring entry (including an auto-lock unlock).
9. `newPassword: ""` (and a non-string cast) -> `InvalidInputError`; `kdf: { memory: 0 }` -> `InvalidInputError`; a
   15-byte salt -> `InvalidInputError`; in all cases the exported bundle before and after is deep-equal and the old
   password still unlocks.
10. Corrupt metadata envelope -> `rotate` fails `CorruptError { sessionID }`, and the exported bundle before and after
    is deep-equal.
11. Corrupt message envelope -> `rotate` fails `CorruptError { sessionID }`, and the exported bundle before and after is
    deep-equal.
12. Corrupt blob metadata or blob content envelope -> `rotate` fails `CorruptError { sessionID }`, and the exported
    bundle before and after is deep-equal.
13. Recovery without `recoveryCode`: create recovery code, `rotate({ password, newPassword })`, then old password fails,
    new password unlocks and data is intact, and `recover({ recoveryCode: oldCode, newPassword: "x" })` fails with
    `InvalidRecoveryCodeError` (recovery row was deleted).
14. Recovery with valid `recoveryCode`: create recovery code, `rotate({ password, newPassword, recoveryCode: code })`,
    then `recover({ recoveryCode: code, newPassword: "third" })` succeeds after rotation; "third" unlocks and all
    data is intact; recovery row is consumed by `recover`.
15. Recovery with a wrong `recoveryCode` -> `rotate` fails `InvalidRecoveryCodeError { sessionID }` and leaves the
    session, password and existing recovery code working (export before/after deep-equal).
16. `recoveryCode` given when no recovery row exists: `rotate` succeeds and creates no recovery row, so `recover` with
    that code fails `InvalidRecoveryCodeError`.
17. Export/import after rotation: rotate, export, import into a fresh temp directory, unlock with the new/current
    password, and verify metadata, messages and blob bytes match.

### 4.2 `packages/core/test/private-sessions-m3-isolation.test.ts`

At least these cases (10-16 tests), using unique marker strings (e.g. `PRIVATE_M3_TITLE_MARKER`, `PRIVATE_M3_TEXT_MARKER`,
`PRIVATE_M3_BLOB_NAME_MARKER`, `PRIVATE_M3_BLOB_BODY_MARKER`, `PRIVATE_M3_PASSWORD_MARKER`):

1. After creating a private session with markers, unlocking, appending messages and putting a blob:
   `Session.Service.get(privateID)` fails `Session.NotFoundError { sessionID: privateID }`.
2. `Session.Service.list()` does not contain the private id; `Session.Service.list({ search: "PRIVATE_M3_TITLE_MARKER" })`
   returns no data.
3. `SessionTransfer.Service.export({ sessionID: privateID })` fails `Session.NotFoundError { sessionID: privateID }`;
   `JSON.stringify(error)` contains none of the markers.
4. After `SessionSearchIndex.ensure(db)` and draining `SessionSearchIndex.buildChunk(db)`,
   `SessionSearch.Service.search({ query })` returns `{ items: [] }` for each of the title, text and blob name markers,
   and `SessionSearch.Service.search()` does not contain the private id.
5. `SessionSearch.Service.read({ sessionID: privateID })` fails `SessionSearch.SessionNotFoundError { sessionID: privateID }`.
6. `session_search_document` has no row for the private session id (query with drizzle or raw SQL).
7. `SpaceTable` has no rows after private operations (or no row whose space/key/value contains the private id or any
   marker).
8. `EventTable` has no row with `aggregate_id === privateID` and no row whose JSON string contains any marker.
9. `SessionTable`, `SessionMessageTable` and `SessionPartTable` have no rows for the private session id.
10. Coexistence: with a regular (legacy) session inserted/created and indexed alongside the private session, searching
    for the regular title/message finds only the regular session, while searching for any private marker returns no
    items; the regular session list/export contains no private markers.
11. A legacy session converted with `PrivateSession.convert` is likewise absent from `Session.list`, `Session.get`,
    `SessionTransfer.export`, and `SessionSearch` (NotFound/empty results, no markers).

Keep each test fast; total runtime under ~20s.

---

## 5. HTTP API and TUI (Option A)

This section documents the server/client/TUI surface added on top of the core service.

### 5.1 Protocol group (`@opencode/protocol/groups/private-session`)

A dedicated `server.privateSession` HTTP group is exposed as `client.api.privateSession` (generated by
`packages/client/script/generate.ts`; client namespace `privateSession`). Routes live under `/api/private-session` and
map one-to-one to the core service:

- `privateSession.list` — `GET /api/private-session` -> `{ data: Summary[] }`
- `privateSession.get` — `GET /api/private-session/:sessionID` -> `{ data: Summary | null }`
- `privateSession.create` — `POST /api/private-session` -> `{ data: Summary }`
- `privateSession.unlock` — `POST /api/private-session/:sessionID/unlock` -> `{ data: Metadata }`
- `privateSession.lock` — `POST /api/private-session/:sessionID/lock` -> 204
- `privateSession.lockAll` — `POST /api/private-session/lock-all` -> 204
- `privateSession.metadata` — `GET /api/private-session/:sessionID/metadata` -> `{ data: Metadata }`
- `privateSession.messages` — `GET /api/private-session/:sessionID/messages` -> `{ data: MessageContent[] }`
- `privateSession.appendMessage` — `POST /api/private-session/:sessionID/messages` -> `{ data: MessageContent }`
- `privateSession.export` — `GET /api/private-session/:sessionID/export` -> `{ data: ExportBundle }`
- `privateSession.import` — `POST /api/private-session/import` -> `{ data: Summary }`
- `privateSession.remove` — `DELETE /api/private-session/:sessionID` -> 204
- `privateSession.putBlob` — `POST /api/private-session/:sessionID/blobs` -> `{ data: BlobInfo }`
- `privateSession.listBlobs` — `GET /api/private-session/:sessionID/blobs` -> `{ data: BlobInfo[] }`
- `privateSession.getBlob` — `GET /api/private-session/:sessionID/blobs/:blobID` -> `{ data: { info: BlobInfo; data: string } }` (`data` is base64)
- `privateSession.removeBlob` — `DELETE /api/private-session/:sessionID/blobs/:blobID` -> 204
- `privateSession.createRecovery` — `POST /api/private-session/:sessionID/recovery` -> `{ data: { code: string } }`
- `privateSession.recover` — `POST /api/private-session/:sessionID/recover` -> 204
- `privateSession.changePassword` — `POST /api/private-session/:sessionID/password` -> 204
- `privateSession.rotate` — `POST /api/private-session/:sessionID/rotate` -> `{ data: Summary }`
- `privateSession.convert` — `POST /api/private-session/convert` -> `{ data: Summary }`

Core errors map to protocol errors without leaking secrets:

| Core error                                | Protocol error                           | HTTP |
| ----------------------------------------- | ---------------------------------------- | ---- |
| `PrivateSession.NotFoundError`            | `PrivateSessionNotFoundError`            | 404  |
| `PrivateSession.LockedError`              | `PrivateSessionLockedError`              | 423  |
| `PrivateSession.InvalidPasswordError`     | `PrivateSessionInvalidPasswordError`     | 403  |
| `PrivateSession.InvalidRecoveryCodeError` | `PrivateSessionInvalidRecoveryCodeError` | 403  |
| `PrivateSession.CorruptError`             | `PrivateSessionCorruptError`             | 422  |
| `PrivateSession.BlobNotFoundError`        | `PrivateSessionBlobNotFoundError`        | 404  |
| `PrivateSession.AlreadyExistsError`       | `ConflictError`                          | 409  |
| `PrivateSession.InvalidInputError`        | `InvalidRequestError`                    | 400  |

`packages/server/src/handlers/private-session.ts` implements the handlers and
`packages/server/src/routes.ts` already provides `PrivateSession.node`. `PrivateSession.Service` stays memory-only for
keys, so a server restart always starts locked.

### 5.2 TUI (`packages/tui`)

Built as the built-in plugin `opencode.private-sessions`
(`packages/tui/src/feature-plugins/system/private-sessions.tsx`, registered in
`packages/tui/src/plugin/builtins.ts`).

- Entry: slash command `/private` (aliases `/vault`, `/secrets`) and command palette entry "Private sessions".
- Vault page:
  - Lists only id, day, and locked/unlocked state for each private session.
  - Keys: `enter` open/unlock, `n` new, `i` import encrypted bundle, `x` export encrypted bundle, `r` recover with
    recovery code, `c` convert a legacy session, `d` delete, `l` lock all, `esc` back.
  - The vault page never displays titles, directories, models, agents, counts, or blob names for locked sessions.
- New session flow: title -> masked password -> masked confirmation -> optional one-time recovery code -> unlocks and
  opens the private session.
- Unlock flow: masked password dialog; wrong password shows `Incorrect password.` and no key is kept. Auto-lock is
  fixed at 5 minutes of idle time for this UI and is sent as `autoLockMs` on `unlock`.
- Private session page:
  - Header shows `Private · locked` / `Private · unlocked`, title only while unlocked, day, id, directory, and the
    remaining auto-lock countdown.
  - Transcript messages are rendered only while unlocked and are not selectable.
  - Composer accepts plain text messages or slash commands:
    - `/help`
    - `/lock`
    - `/attach <path>`
    - `/blobs`
    - `/remove-blob <blobID>`
    - `/export [path]`
    - `/password`
    - `/recovery`
    - `/rotate`
  - Leaving the page locks the session; closing the page or process locks the session; expired auto-lock clears
    decrypted state from the TUI and returns to the vault.
- Attachment import uses `putBlob` with base64 bytes; preview uses `getBlob` and is kept in memory only. Exported files
  are ciphertext-only JSON bundles written with mode `0600`.
- Password inputs use the masked `DialogSecret` (`packages/tui/src/ui/dialog-secret.tsx`); recovery codes use the
  one-time `DialogRecoveryCode` (`packages/tui/src/ui/dialog-recovery-code.tsx`).
- The private session composer is separate from the normal prompt, so private titles, messages, and passwords are not
  written to `prompt-history.jsonl`, `prompt-stash.jsonl`, persisted session tabs, or the terminal session title.
