import { PrivateSession } from "@opencode/core/session/private"
import {
  ConflictError,
  InvalidRequestError,
  PrivateSessionBlobNotFoundError,
  PrivateSessionCorruptError,
  PrivateSessionInvalidPasswordError,
  PrivateSessionInvalidRecoveryCodeError,
  PrivateSessionLockedError,
  PrivateSessionNotFoundError,
} from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"

const bytesToBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")
const base64ToBytes = (value: string) => new Uint8Array(Buffer.from(value, "base64"))
const decodeSalt = (salt: string | undefined) =>
  salt === undefined ? undefined : new Uint8Array(Buffer.from(salt, "base64"))

const mapErrors = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.catchTags({
      "PrivateSession.NotFoundError": (error: PrivateSession.NotFoundError) =>
        Effect.fail(
          new PrivateSessionNotFoundError({
            sessionID: error.sessionID,
            message: `Private session not found: ${error.sessionID}`,
          }),
        ),
      "PrivateSession.LockedError": (error: PrivateSession.LockedError) =>
        Effect.fail(
          new PrivateSessionLockedError({
            sessionID: error.sessionID,
            message: "This private session is locked. Unlock it first.",
          }),
        ),
      "PrivateSession.InvalidPasswordError": (error: PrivateSession.InvalidPasswordError) =>
        Effect.fail(
          new PrivateSessionInvalidPasswordError({
            sessionID: error.sessionID,
            message: "Incorrect password.",
          }),
        ),
      "PrivateSession.InvalidRecoveryCodeError": (error: PrivateSession.InvalidRecoveryCodeError) =>
        Effect.fail(
          new PrivateSessionInvalidRecoveryCodeError({
            sessionID: error.sessionID,
            message: "Recovery code is invalid or has already been used.",
          }),
        ),
      "PrivateSession.CorruptError": (error: PrivateSession.CorruptError) =>
        Effect.fail(
          new PrivateSessionCorruptError({
            sessionID: error.sessionID,
            message: "Private session data is damaged and could not be decrypted.",
          }),
        ),
      "PrivateSession.BlobNotFoundError": (error: PrivateSession.BlobNotFoundError) =>
        Effect.fail(
          new PrivateSessionBlobNotFoundError({
            sessionID: error.sessionID,
            blobID: error.blobID,
            message: `Private session blob not found: ${error.blobID}`,
          }),
        ),
      "PrivateSession.AlreadyExistsError": (error: PrivateSession.AlreadyExistsError) =>
        Effect.fail(
          new ConflictError({
            resource: error.id,
            message: `Private session already exists: ${error.id}`,
          }),
        ),
      "PrivateSession.InvalidInputError": (error: PrivateSession.InvalidInputError) =>
        Effect.fail(new InvalidRequestError({ message: error.message, kind: "private_session" })),
    } as never),
  )

export const PrivateSessionHandler = HttpApiBuilder.group(Api, "server.privateSession", (handlers) =>
  Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service

    return handlers
      .handle(
        "privateSession.list",
        Effect.fnUntraced(function* () {
          return { data: yield* sessions.list() }
        }),
      )
      .handle(
        "privateSession.get",
        Effect.fnUntraced(function* (ctx) {
          return { data: (yield* sessions.get(ctx.params.sessionID)) ?? null }
        }),
      )
      .handle(
        "privateSession.create",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* mapErrors(
              sessions.create({
                id: ctx.payload.id,
                day: ctx.payload.day,
                password: ctx.payload.password,
                title: ctx.payload.title,
                directory: ctx.payload.directory,
                model: ctx.payload.model,
                agent: ctx.payload.agent,
                parentID: ctx.payload.parentID,
                kdf: ctx.payload.kdf,
                salt: decodeSalt(ctx.payload.salt),
              }),
            ),
          }
        }),
      )
      .handle(
        "privateSession.unlock",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* mapErrors(
              sessions.unlock(
                ctx.params.sessionID,
                ctx.payload.password,
                ctx.payload.autoLockMs === undefined ? undefined : { autoLockMs: ctx.payload.autoLockMs },
              ),
            ),
          }
        }),
      )
      .handle(
        "privateSession.lock",
        Effect.fnUntraced(function* (ctx) {
          yield* sessions.lock(ctx.params.sessionID)
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "privateSession.lockAll",
        Effect.fnUntraced(function* () {
          yield* sessions.lockAll()
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "privateSession.metadata",
        Effect.fnUntraced(function* (ctx) {
          return { data: yield* mapErrors(sessions.metadata(ctx.params.sessionID)) }
        }),
      )
      .handle(
        "privateSession.messages",
        Effect.fnUntraced(function* (ctx) {
          return { data: yield* mapErrors(sessions.messages(ctx.params.sessionID)) }
        }),
      )
      .handle(
        "privateSession.appendMessage",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* mapErrors(
              sessions.appendMessage({
                sessionID: ctx.params.sessionID,
                id: ctx.payload.id,
                role: ctx.payload.role,
                text: ctx.payload.text,
                metadata: ctx.payload.metadata,
                time: ctx.payload.time,
              }),
            ),
          }
        }),
      )
      .handle(
        "privateSession.export",
        Effect.fnUntraced(function* (ctx) {
          return { data: yield* mapErrors(sessions.export(ctx.params.sessionID)) }
        }),
      )
      .handle(
        "privateSession.import",
        Effect.fnUntraced(function* (ctx) {
          return { data: yield* mapErrors(sessions.import(ctx.payload.bundle)) }
        }),
      )
      .handle(
        "privateSession.remove",
        Effect.fnUntraced(function* (ctx) {
          yield* mapErrors(sessions.remove(ctx.params.sessionID))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "privateSession.putBlob",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* mapErrors(
              sessions.putBlob({
                sessionID: ctx.params.sessionID,
                id: ctx.payload.id,
                name: ctx.payload.name,
                mime: ctx.payload.mime,
                metadata: ctx.payload.metadata,
                data: base64ToBytes(ctx.payload.data),
              }),
            ),
          }
        }),
      )
      .handle(
        "privateSession.listBlobs",
        Effect.fnUntraced(function* (ctx) {
          return { data: yield* mapErrors(sessions.listBlobs(ctx.params.sessionID)) }
        }),
      )
      .handle(
        "privateSession.getBlob",
        Effect.fnUntraced(function* (ctx) {
          const result = yield* mapErrors(sessions.getBlob(ctx.params.sessionID, ctx.params.blobID))
          return { data: { info: result.info, data: bytesToBase64(result.data) } }
        }),
      )
      .handle(
        "privateSession.removeBlob",
        Effect.fnUntraced(function* (ctx) {
          yield* mapErrors(sessions.removeBlob(ctx.params.sessionID, ctx.params.blobID))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "privateSession.createRecovery",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* mapErrors(
              sessions.createRecovery({
                sessionID: ctx.params.sessionID,
                password: ctx.payload.password,
                kdf: ctx.payload.kdf,
                salt: decodeSalt(ctx.payload.salt),
              }),
            ),
          }
        }),
      )
      .handle(
        "privateSession.recover",
        Effect.fnUntraced(function* (ctx) {
          yield* mapErrors(
            sessions.recover({
              sessionID: ctx.params.sessionID,
              recoveryCode: ctx.payload.recoveryCode,
              newPassword: ctx.payload.newPassword,
              kdf: ctx.payload.kdf,
              salt: decodeSalt(ctx.payload.salt),
            }),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "privateSession.changePassword",
        Effect.fnUntraced(function* (ctx) {
          yield* mapErrors(
            sessions.changePassword({
              sessionID: ctx.params.sessionID,
              oldPassword: ctx.payload.oldPassword,
              newPassword: ctx.payload.newPassword,
              kdf: ctx.payload.kdf,
              salt: decodeSalt(ctx.payload.salt),
            }),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "privateSession.rotate",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* mapErrors(
              sessions.rotate({
                sessionID: ctx.params.sessionID,
                password: ctx.payload.password,
                newPassword: ctx.payload.newPassword,
                recoveryCode: ctx.payload.recoveryCode,
                kdf: ctx.payload.kdf,
                salt: decodeSalt(ctx.payload.salt),
              }),
            ),
          }
        }),
      )
      .handle(
        "privateSession.convert",
        Effect.fnUntraced(function* (ctx) {
          return {
            data: yield* mapErrors(
              sessions.convert({
                sessionID: ctx.payload.sessionID,
                password: ctx.payload.password,
                day: ctx.payload.day,
                kdf: ctx.payload.kdf,
                salt: decodeSalt(ctx.payload.salt),
              }),
            ),
          }
        }),
      )
  }),
)
