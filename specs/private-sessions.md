# Private Sessions — Vault & Store Specification (v1)

Opt-in, password-protected sessions for OpenCode. Threat model: the notebook (disk image, DB, backups) falls into
wrong hands; without the password they must not be able to read session content or metadata. Everything sensitive is
encrypted at rest with a key derived from a user password with **Argon2id** and a per-session random data key.

This document is the **only** source of truth for the black-box tests. Implementations must not be read while writing
tests.

---

## 1. Modules and exports

### 1.1 `@opencode/schema/private-session` (`packages/schema/src/private-session.ts`)

Effect Schemas (namespace export `PrivateSessionSchema`):

```ts
export const KdfParams = Schema.Struct({
  memory: Schema.Int,        // Argon2 memory cost in KiB
  passes: Schema.Int,        // Argon2 iterations (time cost)
  parallelism: Schema.Int,   // Argon2 lanes
})

export const Envelope = Schema.Struct({
  v: Schema.Literal(1),
  alg: Schema.Literal("aes-256-gcm"),
  nonce: Schema.String,      // base64, exactly 12 bytes
  ciphertext: Schema.String, // base64, ciphertext || 16-byte GCM tag
})

export const KeySlot = Schema.Struct({
  v: Schema.Literal(1),
  alg: Schema.Literal("argon2id"),
  params: KdfParams,
  salt: Schema.String,       // base64, exactly 16 bytes
  dek: Envelope,             // the random 32-byte DEK, sealed with the password-derived KEK
})

export const MessageRole = Schema.Literals(["user", "assistant", "system"])

export const Metadata = Schema.Struct({
  title: Schema.String,
  directory: Schema.String,
  model: Schema.optional(Schema.Struct({
    providerID: Schema.String,
    id: Schema.String,
    variant: Schema.optional(Schema.String),
  })),
  agent: Schema.optional(Schema.String),
  parentID: Schema.optional(Schema.String),
})

export const MessageContent = Schema.Struct({
  id: Schema.String,
  role: MessageRole,
  text: Schema.String,
  time: Schema.Number,
  metadata: Schema.optional(Schema.Unknown),
})

export const Summary = Schema.Struct({
  id: Schema.String,
  day: Schema.String,        // "YYYY-MM-DD"
  unlocked: Schema.Boolean,
})

export const ExportBundle = Schema.Struct({
  format: Schema.Literal("opencode-private-session"),
  version: Schema.Literal(1),
  session: Schema.Struct({ id: Schema.String, day: Schema.String }),
  keySlot: KeySlot,
  metadata: Envelope,
  messages: Schema.Array(Schema.Struct({ id: Schema.String, seq: Schema.Int, envelope: Envelope })),
})
```

Type helpers: `KdfParams`, `Envelope`, `KeySlot`, `Metadata`, `MessageContent`, `Summary`, `ExportBundle` types are the
`Schema.Schema.Type` of the matching schema.

### 1.2 `@opencode/core/session/vault` (`packages/core/src/session/vault.ts`)

Namespace export: `export * as Vault from "./vault.js"`.

Constants:

```ts
Vault.KDF_DEFAULTS = { memory: 65536, passes: 3, parallelism: 1 }
Vault.SALT_BYTES = 16
Vault.DEK_BYTES = 32
Vault.NONCE_BYTES = 12
Vault.TAG_BYTES = 16
```

Context strings (AAD):

```ts
Vault.aad.vault(sessionID)              // `private-session:${sessionID}:vault`
Vault.aad.metadata(sessionID)           // `private-session:${sessionID}:metadata`
Vault.aad.message(sessionID, messageID) // `private-session:${sessionID}:message:${messageID}`
```

Errors (both Effect tagged errors; thrown synchronously by the pure functions below):

- `Vault.PasswordError` (`_tag: "Vault.PasswordError"`) — AEAD authentication failed: wrong password, wrong key, wrong
  AAD / session / record, or tampered ciphertext/tag.
- `Vault.FormatError` (`_tag: "Vault.FormatError"`) — malformed input: invalid base64, wrong field lengths, unsupported
  version/algorithm, invalid JSON, bad argument lengths.

Pure functions (synchronous):

```ts
deriveKey(password: string, salt: Uint8Array, params: KdfParams): Uint8Array
```
Argon2id with the given parameters; returns 32 bytes (key length 32, i.e. `tagLength: 32`).
- `salt` must be exactly 16 bytes, otherwise `FormatError`.
- `memory`, `passes`, `parallelism` must be positive integers, otherwise `FormatError`.

Known-answer vectors (independently verified):

| password | salt (UTF-8 bytes) | memory | passes | parallelism | expected hex (32 bytes) |
|---|---|---|---|---|---|
| `correct horse battery staple` | `0123456789abcdef` | 1024 | 1 | 1 | `6b34cbba390ae79349880134fc8e9d579addbd6f0c5e62c497218691d2e7b970` |
| `correct horse battery staple` | `0123456789abcdef` | 65536 | 3 | 1 | `94c86f541abdb3d9aabfea59aa03963549483e9c0b1a79336e76b54cee6c917e` |

```ts
createKeySlot(
  sessionID: string,
  password: string,
  options?: { params?: Partial<KdfParams>; salt?: Uint8Array; dek?: Uint8Array },
): { keySlot: KeySlot; dek: Uint8Array }
```
- `params` = `{ ...Vault.KDF_DEFAULTS, ...options.params }`.
- `salt` = random 16 bytes unless given (wrong length → `FormatError`).
- `dek` = random 32 bytes unless given (wrong length → `FormatError`).
- Derives `kek = deriveKey(password, salt, params)`.
- `keySlot = { v: 1, alg: "argon2id", params, salt: base64(salt), dek: seal(kek, aad.vault(sessionID), dek) }`.
- Returns `{ keySlot, dek }`.

```ts
unwrapKeySlot(sessionID: string, keySlot: KeySlot, password: string): Uint8Array
```
- Decodes `keySlot.salt` (wrong length / invalid → `FormatError`), derives KEK, opens `keySlot.dek` with
  `aad.vault(sessionID)`.
- Wrong password, different `sessionID`, or tampered `keySlot.dek` → `PasswordError`.
- Unwrapped DEK length must be 32, otherwise `FormatError`.

```ts
rewrapKeySlot(
  sessionID: string,
  keySlot: KeySlot,
  oldPassword: string,
  newPassword: string,
  options?: { params?: Partial<KdfParams>; salt?: Uint8Array },
): KeySlot
```
- Recovers the DEK with `oldPassword` (failure → `PasswordError`).
- Returns a new key slot wrapping the **same** DEK with `newPassword`.
- `params` = `options.params ? { ...Vault.KDF_DEFAULTS, ...options.params } : keySlot.params`.
- `salt` = random 16 bytes unless `options.salt` is given (wrong length → `FormatError`).
- The old `keySlot` object is not mutated.

```ts
seal(dek: Uint8Array, aad: string, plaintext: string | Uint8Array): Envelope
```
- AES-256-GCM with a fresh random 12-byte nonce. Strings are UTF-8 encoded.
- `ciphertext` = base64(ciphertext bytes || 16-byte auth tag).
- `dek.length !== 32` → `FormatError`.

```ts
open(dek: Uint8Array, aad: string, envelope: Envelope): Uint8Array
```
- Returns raw plaintext bytes. AEAD auth failure → `PasswordError`.
- Invalid schema (v/alg wrong), non-base64 fields, nonce not 12 bytes, ciphertext shorter than 16 bytes → `FormatError`.

```ts
openString(dek: Uint8Array, aad: string, envelope: Envelope): string
sealJson(dek: Uint8Array, aad: string, value: unknown): Envelope
openJson(dek: Uint8Array, aad: string, envelope: Envelope): unknown
```
- `openString` is `open` + UTF-8 decode.
- `sealJson` is `JSON.stringify(value)` then `seal`.
- `openJson` is `openString` then `JSON.parse`; unparseable JSON → `FormatError`.

```ts
encodeEnvelope(envelope: Envelope): string      // JSON.stringify
decodeEnvelope(text: string): Envelope          // validate; bad JSON/shape → FormatError
encodeKeySlot(keySlot: KeySlot): string
decodeKeySlot(text: string): KeySlot            // validate; bad JSON/shape → FormatError
```

### 1.3 `@opencode/core/session/private` (`packages/core/src/session/private.ts`)

Namespace export: `export * as PrivateSession from "./private.js"`.

Effect service, built like other core DB nodes:

```ts
export class Service extends Context.Service<Service, Interface>()("@opencode/PrivateSession") {}
export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
```

Errors (Effect tagged errors, fail channel):

- `PrivateSession.NotFoundError` — `{ sessionID: Schema.String }`
- `PrivateSession.LockedError` — `{ sessionID: Schema.String }`
- `PrivateSession.InvalidPasswordError` — `{ sessionID: Schema.String }`
- `PrivateSession.CorruptError` — `{ sessionID: Schema.String }` (stored ciphertext fails authentication/parse after
  the key is available, e.g. tampered row or envelope copied from another session)
- `PrivateSession.AlreadyExistsError` — `{ id: Schema.String }` (duplicate session id or duplicate message id)
- `PrivateSession.InvalidInputError` — `{ message: Schema.String }`

Interface:

```ts
interface Interface {
  create(input: {
    password: string
    title: string
    directory: string
    id?: string
    day?: string                  // "YYYY-MM-DD"; default: current UTC date at call time
    model?: { providerID: string; id: string; variant?: string }
    agent?: string
    parentID?: string
    kdf?: Partial<KdfParams>      // test override, e.g. { memory: 1024, passes: 1, parallelism: 1 }
    salt?: Uint8Array
  }): Effect.Effect<Summary, AlreadyExistsError | InvalidInputError>

  list(): Effect.Effect<Summary[]>
  get(sessionID: string): Effect.Effect<Summary | undefined>

  unlock(sessionID: string, password: string): Effect.Effect<Metadata, NotFoundError | InvalidPasswordError | CorruptError>
  lock(sessionID: string): Effect.Effect<void>
  isUnlocked(sessionID: string): Effect.Effect<boolean>

  metadata(sessionID: string): Effect.Effect<Metadata, NotFoundError | LockedError | CorruptError>

  appendMessage(input: {
    sessionID: string
    role: "user" | "assistant" | "system"
    text: string
    metadata?: unknown
    id?: string
    time?: number                 // default: Date.now()
  }): Effect.Effect<MessageContent, NotFoundError | LockedError | AlreadyExistsError | InvalidInputError>

  messages(sessionID: string): Effect.Effect<MessageContent[], NotFoundError | LockedError | CorruptError>

  changePassword(input: {
    sessionID: string
    oldPassword: string
    newPassword: string
    kdf?: Partial<KdfParams>
    salt?: Uint8Array
  }): Effect.Effect<void, NotFoundError | InvalidPasswordError | InvalidInputError | CorruptError>

  export(sessionID: string): Effect.Effect<ExportBundle, NotFoundError>

  import(bundle: ExportBundle): Effect.Effect<Summary, AlreadyExistsError | InvalidInputError>

  remove(sessionID: string): Effect.Effect<void, NotFoundError>
}
```

#### Semantics

**Storage tables** (SQLite, created by migration; no plaintext session content in any column):

```
private_session(
  id         TEXT PRIMARY KEY,
  day        TEXT NOT NULL,          -- "YYYY-MM-DD"
  key_slot   TEXT NOT NULL,          -- Vault.encodeKeySlot(keySlot)
  metadata   TEXT NOT NULL           -- JSON envelope: Vault.encodeEnvelope(sealJson(dek, aad.metadata(id), metadata))
)

private_session_message(
  id          TEXT PRIMARY KEY,      -- message id
  session_id  TEXT NOT NULL REFERENCES private_session(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,      -- 1-based per session
  envelope    TEXT NOT NULL,         -- JSON envelope of MessageContent sealed with aad.message(sessionID, messageID)
  UNIQUE(session_id, seq)
)
```

**create**:
- Validates: non-empty `password`, `day` (if given) matches `^\d{4}-\d{2}-\d{2}$`, else `InvalidInputError`.
- `id` defaults to a new unique id (`SessionSchema.ID.create()`).
- Existing id → `AlreadyExistsError { id }`.
- Builds metadata `{ title, directory, ...(model ? { model } : {}), ...(agent ? { agent } : {}), ...(parentID ? { parentID } : {}) }`.
- Creates key slot with `Vault.createKeySlot(id, password, { params: kdf, salt })` (default KDF params when `kdf`
  omitted). Seals metadata with `Vault.sealJson(dek, Vault.aad.metadata(id), metadata)`.
- Inserts the row. **Does not leave the session unlocked**: the returned summary has `unlocked: false` and subsequent
  `metadata`/`messages`/`appendMessage` calls fail with `LockedError` until `unlock`.
- Returns `{ id, day, unlocked: false }`.

**list / get**:
- `list` returns all sessions ordered by `day` **descending**, then `id` **ascending**. `unlocked` reflects the
  service's in-memory keyring. Summaries never contain title, directory, model, agent, parentID or message counts.
- `get` returns the summary or `undefined`.

**unlock / lock / isUnlocked**:
- `unlock`: unknown session → `NotFoundError`. Unwraps DEK with `Vault.unwrapKeySlot`. Wrong password →
  `InvalidPasswordError` (keyring unchanged). Bad/corrupt key slot or metadata envelope → `CorruptError`. On success
  stores the DEK in the in-memory keyring for this service instance and returns the decrypted `Metadata`.
- `lock`: removes and zeroes the key from the in-memory keyring. Never fails; unknown/already-locked session is a
  no-op.
- `isUnlocked`: `true` only while this service instance holds the DEK.

**Keyring lifetime**: keys live only in memory of one `PrivateSession.Service` instance. A new service instance over
the same database (a "restart") starts locked for every session; persisted rows never contain the DEK or password.

**metadata**: locked → `LockedError`; missing → `NotFoundError`; decrypts and returns `Metadata`; auth/parse failure →
`CorruptError`.

**appendMessage**:
- Missing session → `NotFoundError`; locked → `LockedError`.
- Invalid role or non-string text or empty text? (text may be any string) or duplicate explicit message id →
  `InvalidInputError` only for invalid role; duplicate id → `AlreadyExistsError { id }`.
- `seq` = max existing seq for the session + 1 (first message is 1).
- Content = `{ id, role, text, time, ...(metadata !== undefined ? { metadata } : {}) }`, sealed with
  `Vault.sealJson(dek, Vault.aad.message(sessionID, id), content)`; stored envelope is `Vault.encodeEnvelope(...)`.
- Returns the content object.

**messages**: missing → `NotFoundError`; locked → `LockedError`. Returns all messages ordered by `seq` ascending.
Decrypts each with its own AAD; auth/parse failure on any row → `CorruptError`.

**changePassword**:
- Missing → `NotFoundError`; empty `newPassword` → `InvalidInputError`.
- Uses `Vault.rewrapKeySlot` with the stored key slot and `oldPassword`. Wrong `oldPassword` → `InvalidPasswordError`.
- Persists the new key slot. The in-memory keyring is unchanged (same DEK). Old password stops working; new password
  works for future `unlock`.

**export**: missing → `NotFoundError`. Works locked or unlocked and performs no decryption. Returns

```ts
{
  format: "opencode-private-session",
  version: 1,
  session: { id, day },
  keySlot,
  metadata,   // stored Envelope
  messages: [{ id, seq, envelope }] // stored Envelopes, seq ascending
}
```

**import**: validates the bundle structurally (invalid → `InvalidInputError`); existing session id →
`AlreadyExistsError { id }`. Inserts session and messages in one transaction, preserving the bundle's session id
(envelopes are AAD-bound to it; import performs no decryption). The imported session is **locked** in this service
instance and can be unlocked with its original password. Returns `{ id, day, unlocked: false }` (or the existing
keyring state if already unlocked — a new id is never unlocked).

**remove**: missing → `NotFoundError`. Deletes the session and all its messages from disk and removes/zeroes any
in-memory key.

#### At-rest invariant

After creating a session, unlocking, appending messages and locking, no file in the data directory (SQLite database
and its `-wal`/`-shm` sidecars) may contain the session title, directory, message text, message metadata values, the
password, or the DEK bytes as plaintext substrings. Only ids, day strings, sequence numbers, key slot JSON, and
ciphertext envelopes are stored.

---

## 2. Test harness

Tests use `bun:test` through `packages/core/test/lib/effect.ts` (`it.effect`) with an isolated temp directory per test
via `tmpdirScoped` from `packages/core/test/fixture/tmpdir.ts`. The database and service graph are built with
`AppNodeBuilder`:

```ts
import { describe, expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { PrivateSession } from "@opencode/core/session/private"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { it } from "./lib/effect"
import { tmpdirScoped } from "./fixture/tmpdir"

const app = (dir: string) =>
  AppNodeBuilder.build(LayerNode.group([PrivateSession.node, Database.node]), [
    Global.node.replace(Global.layerWith({ data: path.join(dir, "data"), config: path.join(dir, "config") })),
    Database.node.replace(Database.configured({ path: path.join(dir, "data", "opencode.db") })),
  ])

describe("PrivateSession", () => {
  it.effect("example", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-")).path
      yield* Effect.gen(function* () {
        const sessions = yield* PrivateSession.Service
        // ...
      }).pipe(Effect.provide(app(dir)))
    }),
  )
})
```

- Error assertions: capture with `yield* effect.pipe(Effect.flip)` or `Effect.exit`, then check `error._tag` (and
  `instanceof` where convenient).
- Use fast KDF parameters `{ memory: 1024, passes: 1, parallelism: 1 }` in every `create`/`changePassword` call
  except the explicit KDF-vector check. Never use `Bun.sleep`.
- The SQLite file is `path.join(dir, "data", "opencode.db")` (sidecars `opencode.db-wal`, `opencode.db-shm` may also
  exist). A "restart" is simulated by running a second `Effect.gen(...).pipe(Effect.provide(app(dir)))` block against
  the same `dir`.

## 3. Required test files

- `packages/core/test/private-sessions-vault.test.ts` — pure `Vault` crypto: Argon2id vectors, key slot
  wrap/unwrap/re-wrap, seal/open round-trip, wrong password, tampered ciphertext/tag, AAD/session/record separation,
  format validation, JSON helpers, encode/decode helpers.
- `packages/core/test/private-sessions-store.test.ts` — `PrivateSession.Service` behavior: create/list/get ordering and
  locked summaries, locked read errors, unlock/lock/isUnlocked, wrong password, metadata/messages round-trip,
  appendMessage seq/id/time/metadata, restart → locked → unlock works, changePassword (old fails, new works, data
  readable), export locked + import (locked, then unlocks), remove, duplicate ids, cross-session envelope swap →
  `CorruptError`, at-rest plaintext scan of DB + sidecar files.
