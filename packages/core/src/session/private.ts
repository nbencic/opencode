export * as PrivateSession from "./private.js"

import { asc, desc, eq, inArray, sql } from "drizzle-orm"
import { Clock, Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { BlobStore } from "@opencode/schema/blob-store"
import { PrivateSessionSchema } from "@opencode/schema/private-session"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Database } from "../database/database.js"
import { Vault } from "./vault.js"
import {
  PrivateSessionBlobTable,
  PrivateSessionMessageTable,
  PrivateSessionRecoveryTable,
  PrivateSessionTable,
  SessionMessageTable,
  SessionPartTable,
  SessionTable,
} from "./sql.js"

export type Summary = PrivateSessionSchema.Summary
export type Metadata = PrivateSessionSchema.Metadata
export type MessageContent = PrivateSessionSchema.MessageContent
export type BlobInfo = PrivateSessionSchema.BlobInfo
export type BlobEntry = PrivateSessionSchema.BlobEntry
export type ExportBundle = PrivateSessionSchema.ExportBundle
export type KdfParams = PrivateSessionSchema.KdfParams

export interface BlobContent {
  readonly info: BlobInfo
  readonly data: Uint8Array
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("PrivateSession.NotFoundError", {
  sessionID: Schema.String,
}) {}

export class LockedError extends Schema.TaggedError<LockedError>()("PrivateSession.LockedError", {
  sessionID: Schema.String,
}) {}

export class InvalidPasswordError extends Schema.TaggedError<InvalidPasswordError>()(
  "PrivateSession.InvalidPasswordError",
  { sessionID: Schema.String },
) {}

export class CorruptError extends Schema.TaggedError<CorruptError>()("PrivateSession.CorruptError", {
  sessionID: Schema.String,
}) {}

export class AlreadyExistsError extends Schema.TaggedError<AlreadyExistsError>()("PrivateSession.AlreadyExistsError", {
  id: Schema.String,
}) {}

export class BlobNotFoundError extends Schema.TaggedError<BlobNotFoundError>()("PrivateSession.BlobNotFoundError", {
  sessionID: Schema.String,
  blobID: Schema.String,
}) {}

export class InvalidRecoveryCodeError extends Schema.TaggedError<InvalidRecoveryCodeError>()(
  "PrivateSession.InvalidRecoveryCodeError",
  { sessionID: Schema.String },
) {}

export class InvalidInputError extends Schema.TaggedError<InvalidInputError>()("PrivateSession.InvalidInputError", {
  message: Schema.String,
}) {}

export interface CreateInput {
  readonly password: string
  readonly title: string
  readonly directory: string
  readonly id?: string
  readonly day?: string
  readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string }
  readonly agent?: string
  readonly parentID?: string
  readonly kdf?: Partial<KdfParams>
  readonly salt?: Uint8Array
}

export interface ChangePasswordInput {
  readonly sessionID: string
  readonly oldPassword: string
  readonly newPassword: string
  readonly kdf?: Partial<KdfParams>
  readonly salt?: Uint8Array
}

export interface AppendMessageInput {
  readonly sessionID: string
  readonly role: PrivateSessionSchema.MessageRole
  readonly text: string
  readonly metadata?: unknown
  readonly id?: string
  readonly time?: number
}

export interface PutBlobInput {
  readonly sessionID: string
  readonly data: Uint8Array
  readonly name?: string
  readonly mime?: string
  readonly metadata?: unknown
  readonly id?: string
}

export interface CreateRecoveryInput {
  readonly sessionID: string
  readonly password: string
  readonly kdf?: Partial<KdfParams>
  readonly salt?: Uint8Array
}

export interface RecoverInput {
  readonly sessionID: string
  readonly recoveryCode: string
  readonly newPassword: string
  readonly kdf?: Partial<KdfParams>
  readonly salt?: Uint8Array
}

export interface ConvertInput {
  readonly sessionID: string
  readonly password: string
  readonly day?: string
  readonly kdf?: Partial<KdfParams>
  readonly salt?: Uint8Array
}

export interface RotateInput {
  readonly sessionID: string
  readonly password: string
  readonly newPassword?: string
  readonly kdf?: Partial<KdfParams>
  readonly salt?: Uint8Array
  readonly recoveryCode?: string
}

export interface Interface {
  readonly create: (input: CreateInput) => Effect.Effect<Summary, AlreadyExistsError | InvalidInputError>
  readonly list: () => Effect.Effect<Summary[]>
  readonly get: (sessionID: string) => Effect.Effect<Summary | undefined>
  readonly unlock: (
    sessionID: string,
    password: string,
    options?: { readonly autoLockMs?: number },
  ) => Effect.Effect<Metadata, NotFoundError | InvalidPasswordError | CorruptError | InvalidInputError>
  readonly lock: (sessionID: string) => Effect.Effect<void>
  readonly lockAll: () => Effect.Effect<void>
  readonly isUnlocked: (sessionID: string) => Effect.Effect<boolean>
  readonly metadata: (sessionID: string) => Effect.Effect<Metadata, NotFoundError | LockedError | CorruptError>
  readonly appendMessage: (
    input: AppendMessageInput,
  ) => Effect.Effect<MessageContent, NotFoundError | LockedError | AlreadyExistsError | InvalidInputError>
  readonly messages: (sessionID: string) => Effect.Effect<MessageContent[], NotFoundError | LockedError | CorruptError>
  readonly changePassword: (
    input: ChangePasswordInput,
  ) => Effect.Effect<void, NotFoundError | InvalidPasswordError | InvalidInputError | CorruptError>
  readonly export: (sessionID: string) => Effect.Effect<ExportBundle, NotFoundError>
  readonly import: (bundle: ExportBundle) => Effect.Effect<Summary, AlreadyExistsError | InvalidInputError>
  readonly remove: (sessionID: string) => Effect.Effect<void, NotFoundError>
  readonly putBlob: (
    input: PutBlobInput,
  ) => Effect.Effect<BlobInfo, NotFoundError | LockedError | AlreadyExistsError | InvalidInputError>
  readonly listBlobs: (sessionID: string) => Effect.Effect<BlobInfo[], NotFoundError | LockedError | CorruptError>
  readonly getBlob: (
    sessionID: string,
    blobID: string,
  ) => Effect.Effect<BlobContent, NotFoundError | LockedError | BlobNotFoundError | CorruptError>
  readonly removeBlob: (
    sessionID: string,
    blobID: string,
  ) => Effect.Effect<void, NotFoundError | LockedError | BlobNotFoundError>
  readonly createRecovery: (
    input: CreateRecoveryInput,
  ) => Effect.Effect<{ readonly code: string }, NotFoundError | InvalidPasswordError | InvalidInputError | CorruptError>
  readonly recover: (
    input: RecoverInput,
  ) => Effect.Effect<void, NotFoundError | InvalidRecoveryCodeError | InvalidInputError | CorruptError>
  readonly convert: (
    input: ConvertInput,
  ) => Effect.Effect<Summary, NotFoundError | AlreadyExistsError | InvalidInputError>
  readonly rotate: (
    input: RotateInput,
  ) => Effect.Effect<
    Summary,
    NotFoundError | InvalidPasswordError | InvalidInputError | CorruptError | InvalidRecoveryCodeError
  >
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PrivateSession") {}

const DAY = /^\d{4}-\d{2}-\d{2}$/
const ROLES = new Set(["user", "assistant", "system"])
const decodeMetadata = Schema.decodeUnknownOption(PrivateSessionSchema.Metadata)
const decodeMessage = Schema.decodeUnknownOption(PrivateSessionSchema.MessageContent)
const decodeBundle = Schema.decodeUnknownOption(PrivateSessionSchema.ExportBundle)
const decodeBlobMetadata = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.optional(Schema.String),
    mime: Schema.optional(Schema.String),
    size: Schema.Finite,
    metadata: Schema.optional(Schema.Unknown),
  }),
)

interface KeyEntry {
  readonly key: Buffer
  readonly autoLockMs?: number
  lastActivity: number
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const initialize = Effect.gen(function* () {
  const database = yield* Database.Service
  const { db } = database
  // DEKs live only here, in one service instance's memory. A restart starts empty and therefore locked.
  const keys = new Map<string, KeyEntry>()

  const sessionRow = (sessionID: string) =>
    db.select().from(PrivateSessionTable).where(eq(PrivateSessionTable.id, sessionID)).get().pipe(Effect.orDie)

  const invalidInput = (error: unknown) =>
    new InvalidInputError({ message: error instanceof Vault.FormatError ? error.message : String(error) })

  const validateKeyOptions = (kdf?: Partial<KdfParams>, salt?: Uint8Array): Effect.Effect<void, InvalidInputError> =>
    Effect.try({
      try: () => {
        if (kdf !== undefined) {
          for (const [name, value] of Object.entries({ ...Vault.KDF_DEFAULTS, ...kdf })) {
            if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
              throw new Vault.FormatError({ message: `${name} must be a positive integer` })
            }
          }
        }
        if (salt !== undefined && (!(salt instanceof Uint8Array) || salt.length !== Vault.SALT_BYTES)) {
          throw new Vault.FormatError({ message: `salt must be ${Vault.SALT_BYTES} bytes` })
        }
      },
      catch: invalidInput,
    })

  const expire = (sessionID: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const entry = keys.get(sessionID)
      if (entry === undefined || entry.autoLockMs === undefined) return false
      const now = yield* Clock.currentTimeMillis
      if (now - entry.lastActivity < entry.autoLockMs) return false
      entry.key.fill(0)
      keys.delete(sessionID)
      return true
    })

  const activeEntry = (sessionID: string): Effect.Effect<KeyEntry | undefined> =>
    Effect.gen(function* () {
      yield* expire(sessionID)
      return keys.get(sessionID)
    })

  const requireEntry = (sessionID: string): Effect.Effect<KeyEntry, LockedError> =>
    Effect.gen(function* () {
      const entry = yield* activeEntry(sessionID)
      if (entry === undefined) return yield* new LockedError({ sessionID })
      return entry
    })

  const touch = (entry: KeyEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      entry.lastActivity = yield* Clock.currentTimeMillis
    })

  const dropEntry = (sessionID: string) => {
    const entry = keys.get(sessionID)
    if (entry !== undefined) {
      entry.key.fill(0)
      keys.delete(sessionID)
    }
  }

  const decryptMetadata = (sessionID: string, dek: Uint8Array, text: string): Effect.Effect<Metadata, CorruptError> =>
    Effect.try({
      try: () => {
        const value = Vault.openJson(dek, Vault.aad.metadata(sessionID), Vault.decodeEnvelope(text))
        const metadata = decodeMetadata(value)
        if (metadata._tag === "None") throw new Error("metadata failed validation")
        return metadata.value
      },
      catch: () => new CorruptError({ sessionID }),
    })

  const decryptMessage = (
    sessionID: string,
    dek: Uint8Array,
    row: { readonly id: string; readonly envelope: string },
  ): Effect.Effect<MessageContent, CorruptError> =>
    Effect.try({
      try: () => {
        const value = Vault.openJson(dek, Vault.aad.message(sessionID, row.id), Vault.decodeEnvelope(row.envelope))
        const message = decodeMessage(value)
        if (message._tag === "None") throw new Error("message failed validation")
        return message.value
      },
      catch: () => new CorruptError({ sessionID }),
    })

  const decryptBlobMetadata = (
    sessionID: string,
    blobID: string,
    dek: Uint8Array,
    text: string,
  ): Effect.Effect<
    { readonly name?: string; readonly mime?: string; readonly size: number; readonly metadata?: unknown },
    CorruptError
  > =>
    Effect.try({
      try: () => {
        const value = Vault.openJson(dek, Vault.aad.blobMetadata(sessionID, blobID), Vault.decodeEnvelope(text))
        const metadata = decodeBlobMetadata(value)
        if (metadata._tag === "None") throw new Error("blob metadata failed validation")
        return metadata.value
      },
      catch: () => new CorruptError({ sessionID }),
    })

  const decryptBlobContent = (
    sessionID: string,
    blobID: string,
    dek: Uint8Array,
    text: string,
  ): Effect.Effect<Uint8Array, CorruptError> =>
    Effect.try({
      try: () => Vault.open(dek, Vault.aad.blobContent(sessionID, blobID), Vault.decodeEnvelope(text)) as Uint8Array,
      catch: () => new CorruptError({ sessionID }),
    })

  const toBlobInfo = (
    sessionID: string,
    id: string,
    seq: number,
    metadata: { readonly name?: string; readonly mime?: string; readonly size: number; readonly metadata?: unknown },
  ): BlobInfo => ({
    id,
    sessionID,
    seq,
    size: metadata.size,
    ...(metadata.name === undefined ? {} : { name: metadata.name }),
    ...(metadata.mime === undefined ? {} : { mime: metadata.mime }),
    ...(metadata.metadata === undefined ? {} : { metadata: metadata.metadata }),
  })

  const blobRow = (sessionID: string, blobID: string) =>
    db
      .select()
      .from(PrivateSessionBlobTable)
      .where(sql`${PrivateSessionBlobTable.id} = ${blobID} AND ${PrivateSessionBlobTable.session_id} = ${sessionID}`)
      .get()
      .pipe(Effect.orDie)

  return Service.of({
    create: Effect.fn("PrivateSession.create")(function* (input) {
      if (typeof input.password !== "string" || input.password.length === 0)
        return yield* new InvalidInputError({ message: "password must not be empty" })
      if (typeof input.title !== "string" || typeof input.directory !== "string")
        return yield* new InvalidInputError({ message: "title and directory must be strings" })
      const day = input.day ?? new Date().toISOString().slice(0, 10)
      if (!DAY.test(day)) return yield* new InvalidInputError({ message: "day must be YYYY-MM-DD" })
      const id = input.id ?? Session.ID.create()
      if (yield* sessionRow(id)) return yield* new AlreadyExistsError({ id })

      const metadata: Metadata = {
        title: input.title,
        directory: input.directory,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        ...(input.parentID === undefined ? {} : { parentID: input.parentID }),
      }
      const created = yield* Effect.try({
        try: () => Vault.createKeySlot(id, input.password, { params: input.kdf, salt: input.salt }),
        catch: invalidInput,
      })
      const metadataEnvelope = yield* Effect.try({
        try: () => Vault.encodeEnvelope(Vault.sealJson(created.dek, Vault.aad.metadata(id), metadata)),
        catch: invalidInput,
      })
      created.dek.fill(0)
      yield* db
        .insert(PrivateSessionTable)
        .values({ id, day, key_slot: Vault.encodeKeySlot(created.keySlot), metadata: metadataEnvelope })
        .run()
        .pipe(Effect.orDie)
      return { id, day, unlocked: false }
    }),

    list: Effect.fn("PrivateSession.list")(function* () {
      const rows = yield* db
        .select({ id: PrivateSessionTable.id, day: PrivateSessionTable.day })
        .from(PrivateSessionTable)
        .orderBy(desc(PrivateSessionTable.day), asc(PrivateSessionTable.id))
        .all()
        .pipe(Effect.orDie)
      const summaries: Summary[] = []
      for (const row of rows) {
        summaries.push({ id: row.id, day: row.day, unlocked: (yield* activeEntry(row.id)) !== undefined })
      }
      return summaries
    }),

    get: Effect.fn("PrivateSession.get")(function* (sessionID) {
      const row = yield* db
        .select({ id: PrivateSessionTable.id, day: PrivateSessionTable.day })
        .from(PrivateSessionTable)
        .where(eq(PrivateSessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (row === undefined) return undefined
      return { id: row.id, day: row.day, unlocked: (yield* activeEntry(row.id)) !== undefined }
    }),

    unlock: Effect.fn("PrivateSession.unlock")(function* (sessionID, password, options) {
      if (options?.autoLockMs !== undefined) {
        const autoLockMs = options.autoLockMs
        if (typeof autoLockMs !== "number" || !Number.isInteger(autoLockMs) || autoLockMs <= 0)
          return yield* new InvalidInputError({ message: "autoLockMs must be a positive integer" })
      }
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const dek = yield* Effect.try({
        try: () => Vault.unwrapKeySlot(sessionID, Vault.decodeKeySlot(row.key_slot), password),
        catch: (error) =>
          error instanceof Vault.PasswordError
            ? new InvalidPasswordError({ sessionID })
            : new CorruptError({ sessionID }),
      })
      const metadata = yield* decryptMetadata(sessionID, dek, row.metadata).pipe(
        Effect.tapError(() => Effect.sync(() => dek.fill(0))),
      )
      dropEntry(sessionID)
      const lastActivity = yield* Clock.currentTimeMillis
      keys.set(sessionID, { key: Buffer.from(dek), autoLockMs: options?.autoLockMs, lastActivity })
      dek.fill(0)
      return metadata
    }),

    lock: Effect.fn("PrivateSession.lock")(function* (sessionID) {
      dropEntry(sessionID)
    }),

    lockAll: Effect.fn("PrivateSession.lockAll")(function* () {
      for (const entry of keys.values()) entry.key.fill(0)
      keys.clear()
    }),

    isUnlocked: Effect.fn("PrivateSession.isUnlocked")(function* (sessionID) {
      return (yield* activeEntry(sessionID)) !== undefined
    }),

    metadata: Effect.fn("PrivateSession.metadata")(function* (sessionID) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const entry = yield* requireEntry(sessionID)
      const metadata = yield* decryptMetadata(sessionID, entry.key, row.metadata)
      yield* touch(entry)
      return metadata
    }),

    appendMessage: Effect.fn("PrivateSession.appendMessage")(function* (input) {
      const row = yield* sessionRow(input.sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID: input.sessionID })
      const entry = yield* requireEntry(input.sessionID)
      if (!ROLES.has(input.role))
        return yield* new InvalidInputError({ message: "role must be user, assistant, or system" })
      if (typeof input.text !== "string") return yield* new InvalidInputError({ message: "text must be a string" })
      const id = input.id ?? SessionMessage.ID.create()
      const duplicate = yield* db
        .select({ id: PrivateSessionMessageTable.id })
        .from(PrivateSessionMessageTable)
        .where(eq(PrivateSessionMessageTable.id, id))
        .get()
        .pipe(Effect.orDie)
      if (duplicate !== undefined) return yield* new AlreadyExistsError({ id })
      const current = yield* db
        .select({ max: sql<number | null>`max(${PrivateSessionMessageTable.seq})` })
        .from(PrivateSessionMessageTable)
        .where(eq(PrivateSessionMessageTable.session_id, input.sessionID))
        .get()
        .pipe(Effect.orDie)
      const seq = (current?.max ?? 0) + 1
      const content: MessageContent = {
        id,
        role: input.role,
        text: input.text,
        time: input.time ?? Date.now(),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      }
      const envelope = Vault.encodeEnvelope(Vault.sealJson(entry.key, Vault.aad.message(input.sessionID, id), content))
      yield* db
        .insert(PrivateSessionMessageTable)
        .values({ id, session_id: input.sessionID, seq, envelope })
        .run()
        .pipe(Effect.orDie)
      yield* touch(entry)
      return content
    }),

    messages: Effect.fn("PrivateSession.messages")(function* (sessionID) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const entry = yield* requireEntry(sessionID)
      const rows = yield* db
        .select({ id: PrivateSessionMessageTable.id, envelope: PrivateSessionMessageTable.envelope })
        .from(PrivateSessionMessageTable)
        .where(eq(PrivateSessionMessageTable.session_id, sessionID))
        .orderBy(asc(PrivateSessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      const messages: MessageContent[] = []
      for (const messageRow of rows) messages.push(yield* decryptMessage(sessionID, entry.key, messageRow))
      yield* touch(entry)
      return messages
    }),

    changePassword: Effect.fn("PrivateSession.changePassword")(function* (input) {
      if (typeof input.newPassword !== "string" || input.newPassword.length === 0)
        return yield* new InvalidInputError({ message: "new password must not be empty" })
      const row = yield* sessionRow(input.sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID: input.sessionID })
      const next = yield* Effect.try({
        try: () =>
          Vault.rewrapKeySlot(
            input.sessionID,
            Vault.decodeKeySlot(row.key_slot),
            input.oldPassword,
            input.newPassword,
            {
              params: input.kdf,
              salt: input.salt,
            },
          ),
        catch: (error) => {
          if (error instanceof Vault.PasswordError) return new InvalidPasswordError({ sessionID: input.sessionID })
          if (error instanceof Vault.FormatError) return new InvalidInputError({ message: error.message })
          return new CorruptError({ sessionID: input.sessionID })
        },
      })
      yield* db
        .update(PrivateSessionTable)
        .set({ key_slot: Vault.encodeKeySlot(next) })
        .where(eq(PrivateSessionTable.id, input.sessionID))
        .run()
        .pipe(Effect.orDie)
      const entry = yield* activeEntry(input.sessionID)
      if (entry !== undefined) yield* touch(entry)
    }),

    export: Effect.fn("PrivateSession.export")(function* (sessionID) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const messageRows = yield* db
        .select({
          id: PrivateSessionMessageTable.id,
          seq: PrivateSessionMessageTable.seq,
          envelope: PrivateSessionMessageTable.envelope,
        })
        .from(PrivateSessionMessageTable)
        .where(eq(PrivateSessionMessageTable.session_id, sessionID))
        .orderBy(asc(PrivateSessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      const blobRows = yield* db
        .select({
          id: PrivateSessionBlobTable.id,
          seq: PrivateSessionBlobTable.seq,
          metadata: PrivateSessionBlobTable.metadata,
          content: PrivateSessionBlobTable.content,
        })
        .from(PrivateSessionBlobTable)
        .where(eq(PrivateSessionBlobTable.session_id, sessionID))
        .orderBy(asc(PrivateSessionBlobTable.seq))
        .all()
        .pipe(Effect.orDie)
      return {
        format: "opencode-private-session",
        version: 1,
        session: { id: row.id, day: row.day },
        keySlot: Vault.decodeKeySlot(row.key_slot),
        metadata: Vault.decodeEnvelope(row.metadata),
        messages: messageRows.map((message) => ({
          id: message.id,
          seq: message.seq,
          envelope: Vault.decodeEnvelope(message.envelope),
        })),
        ...(blobRows.length === 0
          ? {}
          : {
              blobs: blobRows.map((blob) => ({
                id: blob.id,
                seq: blob.seq,
                metadata: Vault.decodeEnvelope(blob.metadata),
                content: Vault.decodeEnvelope(blob.content),
              })),
            }),
      } satisfies ExportBundle
    }),

    import: Effect.fn("PrivateSession.import")(function* (input) {
      const decoded = decodeBundle(input)
      if (decoded._tag === "None") return yield* new InvalidInputError({ message: "invalid export bundle" })
      const bundle = decoded.value as ExportBundle
      if (!DAY.test(bundle.session.day)) return yield* new InvalidInputError({ message: "day must be YYYY-MM-DD" })
      const messageIDs = new Set<string>()
      const seqs = new Set<number>()
      for (const message of bundle.messages) {
        if (messageIDs.has(message.id)) return yield* new InvalidInputError({ message: "duplicate message id" })
        if (seqs.has(message.seq)) return yield* new InvalidInputError({ message: "duplicate message seq" })
        messageIDs.add(message.id)
        seqs.add(message.seq)
      }
      const blobs = bundle.blobs ?? []
      const blobIDs = new Set<string>()
      const blobSeqs = new Set<number>()
      for (const blob of blobs) {
        if (blobIDs.has(blob.id)) return yield* new InvalidInputError({ message: "duplicate blob id" })
        if (blobSeqs.has(blob.seq)) return yield* new InvalidInputError({ message: "duplicate blob seq" })
        blobIDs.add(blob.id)
        blobSeqs.add(blob.seq)
      }
      const existing = yield* sessionRow(bundle.session.id)
      if (existing !== undefined) return yield* new AlreadyExistsError({ id: bundle.session.id })
      if (bundle.messages.length > 0) {
        const taken = yield* db
          .select({ id: PrivateSessionMessageTable.id })
          .from(PrivateSessionMessageTable)
          .where(inArray(PrivateSessionMessageTable.id, [...messageIDs]))
          .get()
          .pipe(Effect.orDie)
        if (taken !== undefined) return yield* new InvalidInputError({ message: "message id already exists" })
      }
      if (blobIDs.size > 0) {
        const taken = yield* db
          .select({ id: PrivateSessionBlobTable.id })
          .from(PrivateSessionBlobTable)
          .where(inArray(PrivateSessionBlobTable.id, [...blobIDs]))
          .get()
          .pipe(Effect.orDie)
        if (taken !== undefined) return yield* new InvalidInputError({ message: "blob id already exists" })
      }
      yield* db
        .transaction(() =>
          Effect.gen(function* () {
            yield* db
              .insert(PrivateSessionTable)
              .values({
                id: bundle.session.id,
                day: bundle.session.day,
                key_slot: Vault.encodeKeySlot(bundle.keySlot),
                metadata: Vault.encodeEnvelope(bundle.metadata),
              })
              .run()
            for (const message of bundle.messages) {
              yield* db
                .insert(PrivateSessionMessageTable)
                .values({
                  id: message.id,
                  session_id: bundle.session.id,
                  seq: message.seq,
                  envelope: Vault.encodeEnvelope(message.envelope),
                })
                .run()
            }
            for (const blob of blobs) {
              yield* db
                .insert(PrivateSessionBlobTable)
                .values({
                  id: blob.id,
                  session_id: bundle.session.id,
                  seq: blob.seq,
                  metadata: Vault.encodeEnvelope(blob.metadata),
                  content: Vault.encodeEnvelope(blob.content),
                })
                .run()
            }
          }),
        )
        .pipe(Effect.orDie)
      return { id: bundle.session.id, day: bundle.session.day, unlocked: false }
    }),

    remove: Effect.fn("PrivateSession.remove")(function* (sessionID) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      dropEntry(sessionID)
      yield* db
        .transaction(() =>
          Effect.gen(function* () {
            yield* db.delete(PrivateSessionBlobTable).where(eq(PrivateSessionBlobTable.session_id, sessionID)).run()
            yield* db
              .delete(PrivateSessionMessageTable)
              .where(eq(PrivateSessionMessageTable.session_id, sessionID))
              .run()
            yield* db
              .delete(PrivateSessionRecoveryTable)
              .where(eq(PrivateSessionRecoveryTable.session_id, sessionID))
              .run()
            yield* db.delete(PrivateSessionTable).where(eq(PrivateSessionTable.id, sessionID)).run()
          }),
        )
        .pipe(Effect.orDie)
    }),

    putBlob: Effect.fn("PrivateSession.putBlob")(function* (input) {
      const row = yield* sessionRow(input.sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID: input.sessionID })
      const entry = yield* requireEntry(input.sessionID)
      if (!(input.data instanceof Uint8Array))
        return yield* new InvalidInputError({ message: "blob data must be a Uint8Array" })
      if (input.name !== undefined && typeof input.name !== "string")
        return yield* new InvalidInputError({ message: "blob name must be a string" })
      if (input.mime !== undefined && typeof input.mime !== "string")
        return yield* new InvalidInputError({ message: "blob mime must be a string" })
      if (input.id !== undefined && (typeof input.id !== "string" || input.id.length === 0))
        return yield* new InvalidInputError({ message: "blob id must be a non-empty string" })
      const id = input.id ?? BlobStore.ID.create()
      const duplicate = yield* db
        .select({ id: PrivateSessionBlobTable.id })
        .from(PrivateSessionBlobTable)
        .where(eq(PrivateSessionBlobTable.id, id))
        .get()
        .pipe(Effect.orDie)
      if (duplicate !== undefined) return yield* new AlreadyExistsError({ id })
      const current = yield* db
        .select({ max: sql<number | null>`max(${PrivateSessionBlobTable.seq})` })
        .from(PrivateSessionBlobTable)
        .where(eq(PrivateSessionBlobTable.session_id, input.sessionID))
        .get()
        .pipe(Effect.orDie)
      const seq = (current?.max ?? 0) + 1
      const metadata = {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.mime === undefined ? {} : { mime: input.mime }),
        size: input.data.byteLength,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      }
      const metadataEnvelope = Vault.encodeEnvelope(
        Vault.sealJson(entry.key, Vault.aad.blobMetadata(input.sessionID, id), metadata),
      )
      const contentEnvelope = Vault.encodeEnvelope(
        Vault.seal(entry.key, Vault.aad.blobContent(input.sessionID, id), input.data),
      )
      yield* db
        .insert(PrivateSessionBlobTable)
        .values({ id, session_id: input.sessionID, seq, metadata: metadataEnvelope, content: contentEnvelope })
        .run()
        .pipe(Effect.orDie)
      yield* touch(entry)
      return toBlobInfo(input.sessionID, id, seq, metadata)
    }),

    listBlobs: Effect.fn("PrivateSession.listBlobs")(function* (sessionID) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const entry = yield* requireEntry(sessionID)
      const rows = yield* db
        .select({
          id: PrivateSessionBlobTable.id,
          seq: PrivateSessionBlobTable.seq,
          metadata: PrivateSessionBlobTable.metadata,
        })
        .from(PrivateSessionBlobTable)
        .where(eq(PrivateSessionBlobTable.session_id, sessionID))
        .orderBy(asc(PrivateSessionBlobTable.seq))
        .all()
        .pipe(Effect.orDie)
      const blobs: BlobInfo[] = []
      for (const blob of rows) {
        const metadata = yield* decryptBlobMetadata(sessionID, blob.id, entry.key, blob.metadata)
        blobs.push(toBlobInfo(sessionID, blob.id, blob.seq, metadata))
      }
      yield* touch(entry)
      return blobs
    }),

    getBlob: Effect.fn("PrivateSession.getBlob")(function* (sessionID, blobID) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const entry = yield* requireEntry(sessionID)
      const blob = yield* blobRow(sessionID, blobID)
      if (blob === undefined) return yield* new BlobNotFoundError({ sessionID, blobID })
      const metadata = yield* decryptBlobMetadata(sessionID, blob.id, entry.key, blob.metadata)
      const data = yield* decryptBlobContent(sessionID, blob.id, entry.key, blob.content)
      yield* touch(entry)
      return { info: toBlobInfo(sessionID, blob.id, blob.seq, metadata), data }
    }),

    removeBlob: Effect.fn("PrivateSession.removeBlob")(function* (sessionID, blobID) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const entry = yield* requireEntry(sessionID)
      const blob = yield* blobRow(sessionID, blobID)
      if (blob === undefined) return yield* new BlobNotFoundError({ sessionID, blobID })
      yield* db
        .delete(PrivateSessionBlobTable)
        .where(sql`${PrivateSessionBlobTable.id} = ${blobID} AND ${PrivateSessionBlobTable.session_id} = ${sessionID}`)
        .run()
        .pipe(Effect.orDie)
      yield* touch(entry)
    }),

    createRecovery: Effect.fn("PrivateSession.createRecovery")(function* (input) {
      const row = yield* sessionRow(input.sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID: input.sessionID })
      const dek = yield* Effect.try({
        try: () => Vault.unwrapKeySlot(input.sessionID, Vault.decodeKeySlot(row.key_slot), input.password),
        catch: (error) =>
          error instanceof Vault.PasswordError
            ? new InvalidPasswordError({ sessionID: input.sessionID })
            : new CorruptError({ sessionID: input.sessionID }),
      })
      const code = Vault.generateRecoveryCode()
      const keySlot = yield* Effect.try({
        try: () => Vault.createKeySlot(input.sessionID, code, { params: input.kdf, salt: input.salt, dek }).keySlot,
        catch: invalidInput,
      }).pipe(Effect.ensuring(Effect.sync(() => dek.fill(0))))
      yield* db
        .transaction(() =>
          Effect.gen(function* () {
            yield* db
              .delete(PrivateSessionRecoveryTable)
              .where(eq(PrivateSessionRecoveryTable.session_id, input.sessionID))
              .run()
            yield* db
              .insert(PrivateSessionRecoveryTable)
              .values({ session_id: input.sessionID, key_slot: Vault.encodeKeySlot(keySlot) })
              .run()
          }),
        )
        .pipe(Effect.orDie)
      return { code }
    }),

    recover: Effect.fn("PrivateSession.recover")(function* (input) {
      const row = yield* sessionRow(input.sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID: input.sessionID })
      if (typeof input.newPassword !== "string" || input.newPassword.length === 0)
        return yield* new InvalidInputError({ message: "new password must not be empty" })
      yield* validateKeyOptions(input.kdf, input.salt)
      const recovery = yield* db
        .select()
        .from(PrivateSessionRecoveryTable)
        .where(eq(PrivateSessionRecoveryTable.session_id, input.sessionID))
        .get()
        .pipe(Effect.orDie)
      if (recovery === undefined) return yield* new InvalidRecoveryCodeError({ sessionID: input.sessionID })
      const recoverySlot = yield* Effect.try({
        try: () => Vault.decodeKeySlot(recovery.key_slot),
        catch: () => new CorruptError({ sessionID: input.sessionID }),
      })
      const dek = yield* Effect.try({
        try: () => Vault.unwrapKeySlot(input.sessionID, recoverySlot, input.recoveryCode),
        catch: (error) =>
          error instanceof Vault.PasswordError
            ? new InvalidRecoveryCodeError({ sessionID: input.sessionID })
            : new CorruptError({ sessionID: input.sessionID }),
      })
      const params = input.kdf === undefined ? recoverySlot.params : { ...Vault.KDF_DEFAULTS, ...input.kdf }
      const next = yield* Effect.try({
        try: () => Vault.createKeySlot(input.sessionID, input.newPassword, { params, salt: input.salt, dek }).keySlot,
        catch: invalidInput,
      }).pipe(Effect.ensuring(Effect.sync(() => dek.fill(0))))
      yield* db
        .transaction(() =>
          Effect.gen(function* () {
            yield* db
              .update(PrivateSessionTable)
              .set({ key_slot: Vault.encodeKeySlot(next) })
              .where(eq(PrivateSessionTable.id, input.sessionID))
              .run()
            yield* db
              .delete(PrivateSessionRecoveryTable)
              .where(eq(PrivateSessionRecoveryTable.session_id, input.sessionID))
              .run()
          }),
        )
        .pipe(Effect.orDie)
    }),

    convert: Effect.fn("PrivateSession.convert")(function* (input) {
      if (typeof input.password !== "string" || input.password.length === 0)
        return yield* new InvalidInputError({ message: "password must not be empty" })
      if (typeof input.sessionID !== "string" || input.sessionID.length === 0)
        return yield* new InvalidInputError({ message: "sessionID must not be empty" })
      if (input.day !== undefined && !DAY.test(input.day))
        return yield* new InvalidInputError({ message: "day must be YYYY-MM-DD" })
      if (yield* sessionRow(input.sessionID)) return yield* new AlreadyExistsError({ id: input.sessionID })
      const legacy = yield* db
        .select()
        .from(SessionTable)
        .where(sql`${SessionTable.id} = ${input.sessionID}`)
        .get()
        .pipe(Effect.orDie)
      if (legacy === undefined) return yield* new NotFoundError({ sessionID: input.sessionID })
      const day = input.day ?? new Date(legacy.time_created).toISOString().slice(0, 10)
      const metadata: Metadata = {
        title: legacy.title ?? "",
        directory: legacy.directory,
        ...(legacy.model === null || legacy.model === undefined ? {} : { model: legacy.model }),
        ...(legacy.agent === null || legacy.agent === undefined ? {} : { agent: legacy.agent }),
        ...(legacy.parent_id === null || legacy.parent_id === undefined ? {} : { parentID: legacy.parent_id }),
      }
      const legacyMessages = yield* db
        .select({
          id: SessionMessageTable.id,
          type: SessionMessageTable.type,
          seq: SessionMessageTable.seq,
          data: SessionMessageTable.data,
          time_created: SessionMessageTable.time_created,
        })
        .from(SessionMessageTable)
        .where(sql`${SessionMessageTable.session_id} = ${input.sessionID}`)
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      const mapped: Array<{
        readonly id: string
        readonly role: PrivateSessionSchema.MessageRole
        readonly text: string
        readonly time: number
      }> = []
      for (const legacyMessage of legacyMessages) {
        const data = asRecord(legacyMessage.data)
        if (data === undefined) continue
        if (legacyMessage.type === "user" || legacyMessage.type === "system") {
          if (typeof data.text !== "string" || data.text.length === 0) continue
          mapped.push({
            id: legacyMessage.id,
            role: legacyMessage.type,
            text: data.text,
            time: legacyMessage.time_created,
          })
          continue
        }
        if (legacyMessage.type !== "assistant" || !Array.isArray(data.content)) continue
        const parts: string[] = []
        for (const part of data.content) {
          const record = asRecord(part)
          if (record?.type === "text" && typeof record.text === "string") parts.push(record.text)
        }
        const text = parts.join("\n\n")
        if (text.length === 0) continue
        mapped.push({ id: legacyMessage.id, role: "assistant", text, time: legacyMessage.time_created })
      }
      if (mapped.length > 0) {
        const taken = yield* db
          .select({ id: PrivateSessionMessageTable.id })
          .from(PrivateSessionMessageTable)
          .where(
            inArray(
              PrivateSessionMessageTable.id,
              mapped.map((message) => message.id),
            ),
          )
          .get()
          .pipe(Effect.orDie)
        if (taken !== undefined) return yield* new InvalidInputError({ message: "message id already exists" })
      }
      const created = yield* Effect.try({
        try: () => Vault.createKeySlot(input.sessionID, input.password, { params: input.kdf, salt: input.salt }),
        catch: invalidInput,
      })
      const sealed = yield* Effect.try({
        try: () => {
          const metadataEnvelope = Vault.encodeEnvelope(
            Vault.sealJson(created.dek, Vault.aad.metadata(input.sessionID), metadata),
          )
          const messages = mapped.map((message, index) => {
            const content: MessageContent = {
              id: message.id,
              role: message.role,
              text: message.text,
              time: message.time,
            }
            return {
              id: message.id,
              seq: index + 1,
              envelope: Vault.encodeEnvelope(
                Vault.sealJson(created.dek, Vault.aad.message(input.sessionID, message.id), content),
              ),
            }
          })
          return { metadataEnvelope, messages }
        },
        catch: invalidInput,
      }).pipe(Effect.ensuring(Effect.sync(() => created.dek.fill(0))))
      yield* db.run(sql`PRAGMA secure_delete = ON`).pipe(Effect.orDie)
      yield* db
        .transaction(() =>
          Effect.gen(function* () {
            yield* db
              .insert(PrivateSessionTable)
              .values({
                id: input.sessionID,
                day,
                key_slot: Vault.encodeKeySlot(created.keySlot),
                metadata: sealed.metadataEnvelope,
              })
              .run()
            for (const message of sealed.messages) {
              yield* db
                .insert(PrivateSessionMessageTable)
                .values({ id: message.id, session_id: input.sessionID, seq: message.seq, envelope: message.envelope })
                .run()
            }
            yield* db
              .delete(SessionPartTable)
              .where(sql`${SessionPartTable.session_id} = ${input.sessionID}`)
              .run()
            yield* db
              .delete(SessionMessageTable)
              .where(sql`${SessionMessageTable.session_id} = ${input.sessionID}`)
              .run()
            yield* db
              .delete(SessionTable)
              .where(sql`${SessionTable.id} = ${input.sessionID}`)
              .run()
          }),
        )
        .pipe(Effect.orDie)
      yield* db.all(sql`PRAGMA wal_checkpoint(TRUNCATE)`).pipe(Effect.orDie)
      yield* db.run(sql`VACUUM`).pipe(Effect.orDie)
      yield* db.all(sql`PRAGMA wal_checkpoint(TRUNCATE)`).pipe(Effect.orDie)
      return { id: input.sessionID, day, unlocked: false }
    }),

    rotate: Effect.fn("PrivateSession.rotate")(function* (input): Effect.fn.Return<
      Summary,
      NotFoundError | InvalidPasswordError | InvalidInputError | CorruptError | InvalidRecoveryCodeError
    > {
      const row = yield* sessionRow(input.sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID: input.sessionID })
      const primarySlot = yield* Effect.try({
        try: () => Vault.decodeKeySlot(row.key_slot),
        catch: () => new CorruptError({ sessionID: input.sessionID }),
      })
      const oldDek = yield* Effect.try({
        try: () => Vault.unwrapKeySlot(input.sessionID, primarySlot, input.password),
        catch: (error) =>
          error instanceof Vault.PasswordError
            ? new InvalidPasswordError({ sessionID: input.sessionID })
            : new CorruptError({ sessionID: input.sessionID }),
      })
      yield* Effect.gen(function* () {
        if (input.newPassword !== undefined) {
          if (typeof input.newPassword !== "string" || input.newPassword.length === 0)
            return yield* new InvalidInputError({ message: "new password must not be empty" })
        }
        yield* validateKeyOptions(input.kdf, input.salt)

        const metadata = yield* decryptMetadata(input.sessionID, oldDek, row.metadata)
        const messageRows = yield* db
          .select({ id: PrivateSessionMessageTable.id, envelope: PrivateSessionMessageTable.envelope })
          .from(PrivateSessionMessageTable)
          .where(eq(PrivateSessionMessageTable.session_id, input.sessionID))
          .orderBy(asc(PrivateSessionMessageTable.seq))
          .all()
          .pipe(Effect.orDie)
        const messages: Array<{ readonly id: string; readonly content: MessageContent }> = []
        for (const message of messageRows) {
          messages.push({
            id: message.id,
            content: yield* decryptMessage(input.sessionID, oldDek, message),
          })
        }
        const blobRows = yield* db
          .select({
            id: PrivateSessionBlobTable.id,
            metadata: PrivateSessionBlobTable.metadata,
            content: PrivateSessionBlobTable.content,
          })
          .from(PrivateSessionBlobTable)
          .where(eq(PrivateSessionBlobTable.session_id, input.sessionID))
          .orderBy(asc(PrivateSessionBlobTable.seq))
          .all()
          .pipe(Effect.orDie)
        const blobs: Array<{
          readonly id: string
          readonly metadata: {
            readonly name?: string
            readonly mime?: string
            readonly size: number
            readonly metadata?: unknown
          }
          readonly data: Uint8Array
        }> = []
        for (const blob of blobRows) {
          blobs.push({
            id: blob.id,
            metadata: yield* decryptBlobMetadata(input.sessionID, blob.id, oldDek, blob.metadata),
            data: yield* decryptBlobContent(input.sessionID, blob.id, oldDek, blob.content),
          })
        }

        const recoveryRow = yield* db
          .select()
          .from(PrivateSessionRecoveryTable)
          .where(eq(PrivateSessionRecoveryTable.session_id, input.sessionID))
          .get()
          .pipe(Effect.orDie)
        let recoverySlot: PrivateSessionSchema.KeySlot | undefined
        if (recoveryRow !== undefined && input.recoveryCode !== undefined) {
          recoverySlot = yield* Effect.try({
            try: () => Vault.decodeKeySlot(recoveryRow.key_slot),
            catch: () => new CorruptError({ sessionID: input.sessionID }),
          })
          const check = yield* Effect.try({
            try: () => Vault.unwrapKeySlot(input.sessionID, recoverySlot!, input.recoveryCode!),
            catch: (error) =>
              error instanceof Vault.PasswordError
                ? new InvalidRecoveryCodeError({ sessionID: input.sessionID })
                : new CorruptError({ sessionID: input.sessionID }),
          })
          check.fill(0)
        }

        const params = input.kdf === undefined ? primarySlot.params : { ...Vault.KDF_DEFAULTS, ...input.kdf }
        const created = yield* Effect.try({
          try: () =>
            Vault.createKeySlot(input.sessionID, input.newPassword ?? input.password, {
              params,
              salt: input.salt,
            }),
          catch: invalidInput,
        })
        yield* Effect.gen(function* () {
          const sealed = yield* Effect.try({
            try: () => {
              const metadataEnvelope = Vault.encodeEnvelope(
                Vault.sealJson(created.dek, Vault.aad.metadata(input.sessionID), metadata),
              )
              const messageEnvelopes = messages.map((message) => ({
                id: message.id,
                envelope: Vault.encodeEnvelope(
                  Vault.sealJson(created.dek, Vault.aad.message(input.sessionID, message.id), message.content),
                ),
              }))
              const blobEnvelopes = blobs.map((blob) => ({
                id: blob.id,
                metadata: Vault.encodeEnvelope(
                  Vault.sealJson(created.dek, Vault.aad.blobMetadata(input.sessionID, blob.id), blob.metadata),
                ),
                content: Vault.encodeEnvelope(
                  Vault.seal(created.dek, Vault.aad.blobContent(input.sessionID, blob.id), blob.data),
                ),
              }))
              const recoveryKeySlot = recoverySlot
                ? Vault.encodeKeySlot(
                    Vault.createKeySlot(input.sessionID, input.recoveryCode!, {
                      params: recoverySlot.params,
                      dek: created.dek,
                    }).keySlot,
                  )
                : undefined
              return { metadataEnvelope, messageEnvelopes, blobEnvelopes, recoveryKeySlot }
            },
            catch: invalidInput,
          })
          yield* db
            .transaction(() =>
              Effect.gen(function* () {
                yield* db
                  .update(PrivateSessionTable)
                  .set({
                    key_slot: Vault.encodeKeySlot(created.keySlot),
                    metadata: sealed.metadataEnvelope,
                  })
                  .where(eq(PrivateSessionTable.id, input.sessionID))
                  .run()
                for (const message of sealed.messageEnvelopes) {
                  yield* db
                    .update(PrivateSessionMessageTable)
                    .set({ envelope: message.envelope })
                    .where(eq(PrivateSessionMessageTable.id, message.id))
                    .run()
                }
                for (const blob of sealed.blobEnvelopes) {
                  yield* db
                    .update(PrivateSessionBlobTable)
                    .set({ metadata: blob.metadata, content: blob.content })
                    .where(eq(PrivateSessionBlobTable.id, blob.id))
                    .run()
                }
                if (recoveryRow !== undefined) {
                  if (sealed.recoveryKeySlot !== undefined) {
                    yield* db
                      .update(PrivateSessionRecoveryTable)
                      .set({ key_slot: sealed.recoveryKeySlot })
                      .where(eq(PrivateSessionRecoveryTable.session_id, input.sessionID))
                      .run()
                  } else {
                    yield* db
                      .delete(PrivateSessionRecoveryTable)
                      .where(eq(PrivateSessionRecoveryTable.session_id, input.sessionID))
                      .run()
                  }
                }
              }),
            )
            .pipe(Effect.orDie)
        }).pipe(Effect.ensuring(Effect.sync(() => created.dek.fill(0))))
        dropEntry(input.sessionID)
      }).pipe(Effect.ensuring(Effect.sync(() => oldDek.fill(0))))
      return { id: row.id, day: row.day, unlocked: false }
    }),
  })
})

const layer = Layer.effect(Service, initialize)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
