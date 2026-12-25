# Private Sessions — Milestone 2 Specification (v1)

Extends `specs/private-sessions.md` (M1). All M1 behavior and tests remain valid and unchanged. This document is the only
source of truth for the M2 black-box tests.

---

## 1. Schema additions (`@opencode/schema/private-session`)

```ts
export const BlobInfo = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
  seq: Schema.Finite, // 1-based per session
  size: Schema.Finite, // plaintext byte length
  name: Schema.optional(Schema.String),
  mime: Schema.optional(Schema.String),
  metadata: Schema.optional(Schema.Unknown),
})
export type BlobInfo = typeof BlobInfo.Type

export const BlobEntry = Schema.Struct({
  id: Schema.String,
  seq: Schema.Finite,
  metadata: Envelope, // sealed Blob metadata object: { name?, mime?, size, metadata? }
  content: Envelope,  // sealed raw blob bytes
})
export type BlobEntry = typeof BlobEntry.Type
```

`ExportBundle` gains an optional field (M1 bundles without it stay valid):

```ts
blobs: Schema.optional(Schema.Array(BlobEntry))
```

`BlobInfo` optional fields `name`, `mime`, `metadata` are omitted when undefined (same convention as `MessageContent`).

---

## 2. Vault additions (`@opencode/core/session/vault`)

Constants and AAD helpers:

```ts
Vault.RECOVERY_CODE_BYTES = 32
Vault.aad.blobMetadata(sessionID, blobID) // `private-session:${sessionID}:blob:${blobID}:metadata`
Vault.aad.blobContent(sessionID, blobID)  // `private-session:${sessionID}:blob:${blobID}:content`

Vault.generateRecoveryCode(): string
```

- `generateRecoveryCode` returns `base64url(randomBytes(32))` with no `=` padding: exactly 43 characters matching
  `/^[A-Za-z0-9_-]{43}$/`. Two calls return different codes.

---

## 3. Storage additions

Additive SQLite tables (created by an additive migration; M1 tables are unchanged):

```
private_session_blob(
  id          TEXT PRIMARY KEY,              -- blob id
  session_id  TEXT NOT NULL REFERENCES private_session(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,              -- 1-based per session
  metadata    TEXT NOT NULL,                 -- JSON envelope, sealed with aad.blobMetadata(sessionID, id)
  content     TEXT NOT NULL,                 -- JSON envelope of raw bytes, sealed with aad.blobContent(sessionID, id)
  UNIQUE(session_id, seq)
)

private_session_recovery(
  session_id  TEXT PRIMARY KEY REFERENCES private_session(id) ON DELETE CASCADE,
  key_slot    TEXT NOT NULL                  -- Vault.encodeKeySlot of a KeySlot wrapping the session DEK with the recovery code
)
```

---

## 4. Service additions (`@opencode/core/session/private`)

New Effect tagged errors (fixture field shapes):

```ts
export class BlobNotFoundError extends Schema.TaggedError<BlobNotFoundError>()("PrivateSession.BlobNotFoundError", {
  sessionID: Schema.String,
  blobID: Schema.String,
}) {}

export class InvalidRecoveryCodeError extends Schema.TaggedError<InvalidRecoveryCodeError>()(
  "PrivateSession.InvalidRecoveryCodeError",
  { sessionID: Schema.String },
) {}
```

`Interface` additions:

```ts
unlock(
  sessionID: string,
  password: string,
  options?: { autoLockMs?: number },
): Effect.Effect<Metadata, NotFoundError | InvalidPasswordError | CorruptError | InvalidInputError>

lockAll(): Effect.Effect<void>

// Encrypted blobs (attachments)
putBlob(input: {
  sessionID: string
  data: Uint8Array
  name?: string
  mime?: string
  metadata?: unknown
  id?: string
}): Effect.Effect<BlobInfo, NotFoundError | LockedError | AlreadyExistsError | InvalidInputError>

listBlobs(sessionID: string): Effect.Effect<BlobInfo[], NotFoundError | LockedError | CorruptError>

getBlob(
  sessionID: string,
  blobID: string,
): Effect.Effect<{ info: BlobInfo; data: Uint8Array }, NotFoundError | LockedError | BlobNotFoundError | CorruptError>

removeBlob(sessionID: string, blobID: string): Effect.Effect<void, NotFoundError | LockedError | BlobNotFoundError>

// Recovery codes
createRecovery(input: {
  sessionID: string
  password: string
  kdf?: Partial<KdfParams>
  salt?: Uint8Array
}): Effect.Effect<{ code: string }, NotFoundError | InvalidPasswordError | InvalidInputError | CorruptError>

recover(input: {
  sessionID: string
  recoveryCode: string
  newPassword: string
  kdf?: Partial<KdfParams>
  salt?: Uint8Array
}): Effect.Effect<void, NotFoundError | InvalidRecoveryCodeError | InvalidInputError | CorruptError>

// Legacy plaintext session conversion
convert(input: {
  sessionID: string
  password: string
  day?: string
  kdf?: Partial<KdfParams>
  salt?: Uint8Array
}): Effect.Effect<Summary, NotFoundError | AlreadyExistsError | InvalidInputError>
```

### 4.1 Blobs

- `putBlob`:
  - unknown session -> `NotFoundError`; session missing key or expired -> `LockedError`.
  - `data` must be a `Uint8Array`; `name`/`mime` when provided must be strings; `id` when provided must be a non-empty
    string. Otherwise `InvalidInputError`. `id` defaults to a new unique non-empty id.
  - duplicate `id` in `private_session_blob` -> `AlreadyExistsError { id }`.
  - `seq` = max existing seq for the session + 1 (first blob is 1).
  - metadata object sealed with `Vault.sealJson(dek, Vault.aad.blobMetadata(sessionID, id), { ...(name ? { name } : {}), ...(mime ? { mime } : {}), size: data.byteLength, ...(metadata !== undefined ? { metadata } : {}) })`
    but note: include `name`/`mime` whenever the input property is defined (including empty string), not only truthy.
    `size` is `data.byteLength`.
  - content sealed with `Vault.seal(dek, Vault.aad.blobContent(sessionID, id), data)`; raw decrypted bytes must round-trip
    byte-for-byte (including arbitrary binary bytes and empty data).
  - returns `BlobInfo` (`{ id, sessionID, seq, size, ...optional fields }`).
  - requires the session to be unlocked; does not unlock it.
- `listBlobs`: unknown session -> `NotFoundError`; locked/expired -> `LockedError`. Returns `BlobInfo` ordered by `seq`
  ascending. Decrypts metadata only; any metadata envelope/parse/validation failure -> `CorruptError`.
- `getBlob`: unknown session -> `NotFoundError`; locked/expired -> `LockedError`; blob row absent for this session
  (including a blob id that belongs to a different session) -> `BlobNotFoundError { sessionID, blobID }`. Decrypts both
  metadata and content; any auth/parse/validation failure -> `CorruptError`. Returns exact `{ info, data }`.
- `removeBlob`: unknown session -> `NotFoundError`; locked/expired -> `LockedError`; absent blob (or another session's
  blob) -> `BlobNotFoundError`. Deletes the row; does not need to decrypt it (removing a corrupt blob succeeds).
- Deleting a session (`remove`) also deletes its blobs and recovery row.

### 4.2 Export/import with blobs

- `export` keeps working while locked and performs no decryption. If the session has no blobs the returned bundle has
  **no `blobs` key at all** (exact M1 shape). If it has blobs, `bundle.blobs` is an array ordered by `seq` ascending of
  `{ id, seq, metadata: Envelope, content: Envelope }` taken from stored envelopes. No plaintext marker (blob name, mime
  marker, blob metadata marker, raw text bytes, password) appears in the serialized bundle.
- `import` accepts bundles with `blobs` absent, empty, or populated. It validates the bundle structurally (malformed ->
  `InvalidInputError`), rejects duplicate blob ids or seqs inside the bundle and blob ids already present in the
  database (`InvalidInputError`), and inserts session, messages, blobs, in one transaction. A bundle without `blobs`
  imports no blobs. Imported session is locked; on unlock all blobs are readable byte-for-byte in seq order.
- At-rest invariant extends to blobs: after putBlob (with unique plaintext name/mime/metadata/content markers), lock, no
  file in the data directory contains those marker strings as plaintext.

### 4.3 Auto-lock

- `unlock(sessionID, password, options?)`: if `options.autoLockMs` is provided it must be a positive integer
  (`Number.isInteger(value) && value > 0`), otherwise `InvalidInputError` (validation happens before touching the
  keyring). The idle deadline is measured with Effect's `Clock.currentTimeMillis` (tests use `it.effect`, whose
  TestClock starts at 0 and advances with `TestClock.adjust`).
- A session unlocked with `autoLockMs` becomes locked once `now - lastActivity >= autoLockMs`, where `lastActivity` is
  the `Clock.currentTimeMillis` at the last **activity**. Expiry is evaluated lazily by the service on every relevant
  call; expired keys are zeroed and removed so `isUnlocked` is false, `list`/`get` report `unlocked: false`, and key
  operations fail with `LockedError`.
- **Activity** (resets `lastActivity` to the current clock time after success): `unlock`, `metadata`, `appendMessage`,
  `messages`, `putBlob`, `listBlobs`, `getBlob`, `removeBlob`, `changePassword` (only if currently unlocked and not
  expired at call start). Non-activity: `isUnlocked`, `list`, `get`, `export`, `remove`, `lock`, `lockAll`.
- Unlocking without `autoLockMs` (or with `{ autoLockMs: undefined }`) means no idle timeout for that unlock and clears
  any previous auto-lock setting for the session. Re-unlocking an already unlocked session with a wrong password leaves
  the existing keyring entry untouched (`InvalidPasswordError`). Unlocking again with the right password replaces the
  key entry (still `unlocked: true`).
- `lock` and `lockAll` cancel any auto-lock. `lockAll` zeroes and removes every in-memory key and never fails.
- A fresh service instance ("restart") is locked for everything regardless of prior auto-lock.

### 4.4 Recovery codes

- `createRecovery`:
  - unknown session -> `NotFoundError`; empty password or wrong password -> `InvalidPasswordError`; invalid kdf/salt ->
    `InvalidInputError`; malformed stored key slot -> `CorruptError`.
  - recovers the current DEK with `password`, generates `code = Vault.generateRecoveryCode()`, creates a second key slot
    wrapping the **same** DEK with `Vault.createKeySlot(sessionID, code, { params: kdf, salt, dek })` (defaults:
    `KDF_DEFAULTS` merged with `kdf`, random 16-byte salt), stores/replaces the single row in
    `private_session_recovery`, zeroes the DEK, and returns `{ code }`.
  - Does not alter the primary password/key slot or the in-memory keyring. Calling again replaces the previous recovery
    slot (old code stops working).
- `recover`:
  - unknown session -> `NotFoundError`; empty `newPassword` -> `InvalidInputError` (checked before the recovery code);
    invalid kdf/salt -> `InvalidInputError`; no recovery row or wrong `recoveryCode` -> `InvalidRecoveryCodeError`;
    malformed recovery/database key slot -> `CorruptError`.
  - unwraps the DEK from the recovery key slot using `recoveryCode`; builds a new primary key slot with `newPassword`
    wrapping the same DEK (params = `{ ...KDF_DEFAULTS, ...kdf }` when `kdf` provided, otherwise the recovery key slot's
    `params`; salt = `salt` if given else random 16 bytes), persists it as `private_session.key_slot` and deletes the
    recovery row in one transaction, zeroes the DEK. In-memory keyring is unchanged.
  - After success: old password fails with `InvalidPasswordError`, new password unlocks and all messages/metadata remain
    readable, recovery code is consumed (a second `recover` fails with `InvalidRecoveryCodeError`).
  - `changePassword` does not touch the recovery row: a previously created recovery code still recovers the session
    after a password change.

### 4.5 Conversion from a legacy plaintext session

`convert` moves one existing event-sourced (plaintext) session into an encrypted private session and deletes the
plaintext source rows.

- Validation order: empty `password` or invalid `day` (`^\d{4}-\d{2}-\d{2}$` when given) -> `InvalidInputError`. If a
  private session with id `sessionID` already exists -> `AlreadyExistsError { id: sessionID }`. If no legacy
  `session_v2` row with that id exists -> `NotFoundError { sessionID }`.
- Metadata built from the legacy `session_v2` row:
  - `title`: `row.title ?? ""`, `directory`: `row.directory`
  - `model`: included only when `row.model` is not null; `agent`: included only when `row.agent` is not null;
    `parentID`: included only when `row.parent_id` is not null.
  - `day`: explicit `day` option when given, otherwise the UTC calendar date of `row.time_created`
    (`new Date(row.time_created).toISOString().slice(0, 10)`).
- Messages mapped from `session_message` rows of that session ordered by `seq` ascending (renumbered to private `seq`
  1..N in inclusion order), using `row.id` as the private message id and `row.time_created` as `time`, with no
  `metadata` field:
  - type `"user"`: `data.text` is a non-empty string -> `role: "user"`, `text: data.text`; otherwise the row is skipped.
  - type `"system"`: same with `role: "system"`.
  - type `"assistant"`: `data.content` is an array; collect all elements that are objects with `type === "text"` and a
    string `text`; join the collected strings with `"\n\n"`; if the joined text is non-empty -> `role: "assistant"` with
    that text; otherwise skipped.
  - every other message type is skipped (`compaction`, `synthetic`, `shell`, `skill`, `idle`, `agent-switched`, etc.).
  - rows with non-JSON-object `data` are skipped.
- Key slot, metadata envelope, and message envelopes are created exactly as in `create` (new DEK, `kdf`/`salt`
  options, AAD helpers, `day` date). The new private session is returned as `{ id: sessionID, day, unlocked: false }`
  and is locked until `unlock`; after unlock metadata and messages match the mapping above.
- Source deletion: in the same transaction that inserts the private rows, delete the legacy `session_part` rows for
  the session, the legacy `session_message` rows for the session, and the `session_v2` row. Free pages/wal must not
  retain plaintext: enable SQLite `PRAGMA secure_delete = ON` before deletion, and after the transaction commit
  checkpoint the WAL (`PRAGMA wal_checkpoint(TRUNCATE)`) and `VACUUM` the database.
- Failure atomicity: any failure (`InvalidInputError`, `AlreadyExistsError`, `NotFoundError`) leaves both the legacy
  source rows and the private tables unchanged.
- At-rest test: create a legacy session/messages with unique title, message text, and password markers, run `convert`,
  then scan every regular file under `dir/data` (opencode.db, -wal, -shm): none of the title marker, user/assistant text
  markers, or password marker may appear as UTF-8 bytes. (The directory path also lives in the plaintext `project`
  table, so do not use a directory marker for this scan.)

### 4.6 Conversion test harness

Tests for `convert` use the same `app(dir)` bootstrap as M1 (`AppNodeBuilder.build(LayerNode.group([PrivateSession.node, Database.node]), [Global.node.replace(...), Database.node.replace(Database.configured({ path: ... }))])`) and create legacy rows directly with drizzle through `const { db } = yield* Database.Service`:

```ts
import { eq } from "drizzle-orm"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionTable, SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"

yield* db.insert(ProjectTable).values({ id: "proj_conv", worktree: "/project", sandboxes: [] } as never).run()
yield* db.insert(SessionTable).values({
  id: "ses_conv1",
  project_id: "proj_conv",
  slug: "conv",
  directory: "/project",
  title: "LEGACY_TITLE_MARKER",
  version: "2.6.7",
  agent: "build",
  model: { providerID: "prov", id: "model" },
  time_created: Date.UTC(2025, 5, 15, 12, 0, 0),
  time_updated: Date.UTC(2025, 5, 15, 12, 0, 0),
} as never).run()
yield* db.insert(SessionMessageTable).values({
  id: "msg_conv_user1",
  session_id: "ses_conv1",
  type: "user",
  seq: 1,
  time_created: 1000,
  time_updated: 1000,
  data: { text: "LEGACY_USER_MARKER", files: [], agents: [], skills: [], time: { created: 1000 } },
} as never).run()
yield* db.insert(SessionMessageTable).values({
  id: "msg_conv_assistant1",
  session_id: "ses_conv1",
  type: "assistant",
  seq: 2,
  time_created: 2000,
  time_updated: 2000,
  data: {
    agent: "build",
    model: { providerID: "prov", id: "model" },
    content: [
      { type: "reasoning", text: "hidden reasoning" },
      { type: "text", text: "LEGACY_ASSISTANT_ONE" },
      { type: "text", text: "LEGACY_ASSISTANT_TWO" },
    ],
    time: { created: 2000 },
  },
} as never).run()
```

Drizzle query builders are Effect-based: execute with `yield* db.insert(...).run()`, `yield* db.select().from(...).where(...).all()` / `.get()`, never with `await` or `Effect.promise(async () => ...)`. Inserting `session_part` rows is not required for conversion tests (inline assistant `content` is what `convert` reads); to check deletion, insert a dummy `session_part` row for a message and assert it is gone after convert.

---

## 5. Required test files

- `packages/core/test/private-sessions-m2.test.ts`: Vault recovery code + blob AAD helpers; blobs round-trip/binary/empty data, errors, locking, corruption, export/import with blobs and backward-compatible bundle without blobs, blob at-rest scan; auto-lock with TestClock (expiry, activity reset, list/get/isUnlocked reflect, re-unlock behavior, lockAll, no auto-lock when omitted); recovery codes (create/recover/errors/regeneration/changePassword interaction).
- `packages/core/test/private-sessions-convert.test.ts`: conversion success (metadata fields, day from time_created and explicit override, message role mapping including assistant text join, skipping non-text/other types), locked after convert, unlock readable, legacy rows and parts deleted, error cases with atomicity, at-rest plaintext scan after convert.

Use fast KDF `{ memory: 1024, passes: 1, parallelism: 1 }` everywhere; use `it.effect` from `./lib/effect` (which provides TestClock) and `tmpdirScoped`. Never use `Bun.sleep`. Keep total runtime under ~25s.
