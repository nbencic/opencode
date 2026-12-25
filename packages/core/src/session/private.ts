export * as PrivateSession from "./private.js"

import { asc, desc, eq, inArray, sql } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { PrivateSessionSchema } from "@opencode/schema/private-session"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Database } from "../database/database.js"
import { Vault } from "./vault.js"
import { PrivateSessionMessageTable, PrivateSessionTable } from "./sql.js"

export type Summary = PrivateSessionSchema.Summary
export type Metadata = PrivateSessionSchema.Metadata
export type MessageContent = PrivateSessionSchema.MessageContent
export type ExportBundle = PrivateSessionSchema.ExportBundle
export type KdfParams = PrivateSessionSchema.KdfParams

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

export interface Interface {
  readonly create: (input: CreateInput) => Effect.Effect<Summary, AlreadyExistsError | InvalidInputError>
  readonly list: () => Effect.Effect<Summary[]>
  readonly get: (sessionID: string) => Effect.Effect<Summary | undefined>
  readonly unlock: (
    sessionID: string,
    password: string,
  ) => Effect.Effect<Metadata, NotFoundError | InvalidPasswordError | CorruptError>
  readonly lock: (sessionID: string) => Effect.Effect<void>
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
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PrivateSession") {}

const DAY = /^\d{4}-\d{2}-\d{2}$/
const ROLES = new Set(["user", "assistant", "system"])
const decodeMetadata = Schema.decodeUnknownOption(PrivateSessionSchema.Metadata)
const decodeMessage = Schema.decodeUnknownOption(PrivateSessionSchema.MessageContent)
const decodeBundle = Schema.decodeUnknownOption(PrivateSessionSchema.ExportBundle)

const initialize = Effect.gen(function* () {
  const database = yield* Database.Service
  const { db } = database
  // DEKs live only here, in one service instance's memory. A restart starts empty and therefore locked.
  const keys = new Map<string, Buffer>()

  const sessionRow = (sessionID: string) =>
    db.select().from(PrivateSessionTable).where(eq(PrivateSessionTable.id, sessionID)).get().pipe(Effect.orDie)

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

  const invalidInput = (error: unknown) =>
    new InvalidInputError({ message: error instanceof Vault.FormatError ? error.message : String(error) })

  const requireKey = (sessionID: string): Effect.Effect<Buffer, LockedError> => {
    const key = keys.get(sessionID)
    return key === undefined ? Effect.fail(new LockedError({ sessionID })) : Effect.succeed(key)
  }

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
        .values({ id, day, key_slot: created.keySlot, metadata: metadataEnvelope })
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
      return rows.map((row) => ({ id: row.id, day: row.day, unlocked: keys.has(row.id) }))
    }),

    get: Effect.fn("PrivateSession.get")(function* (sessionID) {
      const row = yield* db
        .select({ id: PrivateSessionTable.id, day: PrivateSessionTable.day })
        .from(PrivateSessionTable)
        .where(eq(PrivateSessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      return row === undefined ? undefined : { id: row.id, day: row.day, unlocked: keys.has(row.id) }
    }),

    unlock: Effect.fn("PrivateSession.unlock")(function* (sessionID, password) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const dek = yield* Effect.try({
        try: () => Vault.unwrapKeySlot(sessionID, row.key_slot, password),
        catch: (error) =>
          error instanceof Vault.PasswordError
            ? new InvalidPasswordError({ sessionID })
            : new CorruptError({ sessionID }),
      })
      const metadata = yield* decryptMetadata(sessionID, dek, row.metadata).pipe(
        Effect.tapError(() => Effect.sync(() => dek.fill(0))),
      )
      const previous = keys.get(sessionID)
      if (previous !== undefined) previous.fill(0)
      keys.set(sessionID, Buffer.from(dek))
      return metadata
    }),

    lock: Effect.fn("PrivateSession.lock")(function* (sessionID) {
      const key = keys.get(sessionID)
      if (key !== undefined) {
        key.fill(0)
        keys.delete(sessionID)
      }
    }),

    isUnlocked: Effect.fn("PrivateSession.isUnlocked")(function* (sessionID) {
      return keys.has(sessionID)
    }),

    metadata: Effect.fn("PrivateSession.metadata")(function* (sessionID) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const dek = yield* requireKey(sessionID)
      return yield* decryptMetadata(sessionID, dek, row.metadata)
    }),

    appendMessage: Effect.fn("PrivateSession.appendMessage")(function* (input) {
      const row = yield* sessionRow(input.sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID: input.sessionID })
      const dek = yield* requireKey(input.sessionID)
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
      const envelope = Vault.encodeEnvelope(Vault.sealJson(dek, Vault.aad.message(input.sessionID, id), content))
      yield* db
        .insert(PrivateSessionMessageTable)
        .values({ id, session_id: input.sessionID, seq, envelope })
        .run()
        .pipe(Effect.orDie)
      return content
    }),

    messages: Effect.fn("PrivateSession.messages")(function* (sessionID) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const dek = yield* requireKey(sessionID)
      const rows = yield* db
        .select({ id: PrivateSessionMessageTable.id, envelope: PrivateSessionMessageTable.envelope })
        .from(PrivateSessionMessageTable)
        .where(eq(PrivateSessionMessageTable.session_id, sessionID))
        .orderBy(asc(PrivateSessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      const messages: MessageContent[] = []
      for (const messageRow of rows) messages.push(yield* decryptMessage(sessionID, dek, messageRow))
      return messages
    }),

    changePassword: Effect.fn("PrivateSession.changePassword")(function* (input) {
      if (typeof input.newPassword !== "string" || input.newPassword.length === 0)
        return yield* new InvalidInputError({ message: "new password must not be empty" })
      const row = yield* sessionRow(input.sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID: input.sessionID })
      const next = yield* Effect.try({
        try: () =>
          Vault.rewrapKeySlot(input.sessionID, row.key_slot, input.oldPassword, input.newPassword, {
            params: input.kdf,
            salt: input.salt,
          }),
        catch: (error) => {
          if (error instanceof Vault.PasswordError) return new InvalidPasswordError({ sessionID: input.sessionID })
          if (error instanceof Vault.FormatError) return new InvalidInputError({ message: error.message })
          return new CorruptError({ sessionID: input.sessionID })
        },
      })
      yield* db
        .update(PrivateSessionTable)
        .set({ key_slot: next })
        .where(eq(PrivateSessionTable.id, input.sessionID))
        .run()
        .pipe(Effect.orDie)
    }),

    export: Effect.fn("PrivateSession.export")(function* (sessionID) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const rows = yield* db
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
      return {
        format: "opencode-private-session",
        version: 1,
        session: { id: row.id, day: row.day },
        keySlot: row.key_slot,
        metadata: Vault.decodeEnvelope(row.metadata),
        messages: rows.map((message) => ({
          id: message.id,
          seq: message.seq,
          envelope: Vault.decodeEnvelope(message.envelope),
        })),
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
      yield* db
        .transaction(() =>
          Effect.gen(function* () {
            yield* db
              .insert(PrivateSessionTable)
              .values({
                id: bundle.session.id,
                day: bundle.session.day,
                key_slot: bundle.keySlot,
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
          }),
        )
        .pipe(Effect.orDie)
      return { id: bundle.session.id, day: bundle.session.day, unlocked: false }
    }),

    remove: Effect.fn("PrivateSession.remove")(function* (sessionID) {
      const row = yield* sessionRow(sessionID)
      if (row === undefined) return yield* new NotFoundError({ sessionID })
      const key = keys.get(sessionID)
      if (key !== undefined) {
        key.fill(0)
        keys.delete(sessionID)
      }
      yield* db
        .transaction(() =>
          Effect.gen(function* () {
            yield* db
              .delete(PrivateSessionMessageTable)
              .where(eq(PrivateSessionMessageTable.session_id, sessionID))
              .run()
            yield* db.delete(PrivateSessionTable).where(eq(PrivateSessionTable.id, sessionID)).run()
          }),
        )
        .pipe(Effect.orDie)
    }),
  })
})

const layer = Layer.effect(Service, initialize)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
