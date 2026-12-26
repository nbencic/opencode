import { PrivateSessionSchema } from "@opencode/schema/private-session"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import {
  ConflictError,
  InvalidRequestError,
  PrivateSessionBlobNotFoundError,
  PrivateSessionCorruptError,
  PrivateSessionInvalidPasswordError,
  PrivateSessionInvalidRecoveryCodeError,
  PrivateSessionLockedError,
  PrivateSessionNotFoundError,
} from "../errors.js"

const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `privateSession.${identifier}`,
    summary,
    description,
  })

const sessionParams = { sessionID: Schema.String }

export const KdfOptions = Schema.Struct({
  memory: Schema.optional(Schema.Finite),
  passes: Schema.optional(Schema.Finite),
  parallelism: Schema.optional(Schema.Finite),
}).annotate({ identifier: "PrivateSession.KdfOptions" })

const KdfFields = {
  kdf: Schema.optional(KdfOptions).annotate({
    description: "Optional Argon2id parameters. Defaults are used when omitted.",
  }),
  salt: Schema.optional(Schema.String).annotate({
    description: "Optional base64-encoded 16-byte Argon2id salt.",
  }),
}

export const CreatePayload = Schema.Struct({
  id: Schema.optional(Schema.String),
  day: Schema.optional(Schema.String),
  password: Schema.String,
  title: Schema.String,
  directory: Schema.String,
  model: Schema.optional(
    Schema.Struct({
      providerID: Schema.String,
      id: Schema.String,
      variant: Schema.optional(Schema.String),
    }),
  ),
  agent: Schema.optional(Schema.String),
  parentID: Schema.optional(Schema.String),
  ...KdfFields,
}).annotate({ identifier: "PrivateSession.CreatePayload" })
export type CreatePayload = typeof CreatePayload.Type

const readErrors = [PrivateSessionNotFoundError, PrivateSessionLockedError, PrivateSessionCorruptError] as const
const lockErrors = [PrivateSessionNotFoundError, PrivateSessionLockedError] as const
const unlockErrors = [
  PrivateSessionNotFoundError,
  PrivateSessionInvalidPasswordError,
  PrivateSessionInvalidRecoveryCodeError,
  PrivateSessionCorruptError,
  InvalidRequestError,
] as const
const blobReadErrors = [
  PrivateSessionNotFoundError,
  PrivateSessionLockedError,
  PrivateSessionBlobNotFoundError,
  PrivateSessionCorruptError,
] as const

export const PrivateSessionGroup = HttpApiGroup.make("server.privateSession")
  .add(
    HttpApiEndpoint.get("privateSession.list", "/api/private-session", {
      success: Schema.Struct({ data: Schema.Array(PrivateSessionSchema.Summary) }),
    }).annotateMerge(
      annotations(
        "list",
        "List private sessions",
        "List private sessions. Locked entries contain only their id, day and unlocked state; no title, directory, model, agent or counts are ever returned while locked.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.get("privateSession.get", "/api/private-session/:sessionID", {
      params: sessionParams,
      success: Schema.Struct({ data: Schema.NullOr(PrivateSessionSchema.Summary) }),
    }).annotateMerge(
      annotations("get", "Get private session", "Read one private session summary, or null when it does not exist."),
    ),
  )
  .add(
    HttpApiEndpoint.post("privateSession.create", "/api/private-session", {
      payload: CreatePayload,
      success: Schema.Struct({ data: PrivateSessionSchema.Summary }),
      error: [InvalidRequestError, ConflictError],
    }).annotateMerge(
      annotations(
        "create",
        "Create private session",
        "Create a password-protected private session. The session is returned locked; call unlock before reading it.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.post("privateSession.unlock", "/api/private-session/:sessionID/unlock", {
      params: sessionParams,
      payload: Schema.Struct({
        password: Schema.String,
        autoLockMs: Schema.optional(Schema.Finite).annotate({
          description: "Positive integer idle timeout in milliseconds.",
        }),
      }),
      success: Schema.Struct({ data: PrivateSessionSchema.Metadata }),
      error: unlockErrors,
    }).annotateMerge(
      annotations(
        "unlock",
        "Unlock private session",
        "Decrypt a private session's metadata with its password and keep the data key in server memory until locked, evicted or auto-locked.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.post("privateSession.lock", "/api/private-session/:sessionID/lock", {
      params: sessionParams,
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      annotations("lock", "Lock private session", "Zero and forget the in-memory key for one private session."),
    ),
  )
  .add(
    HttpApiEndpoint.post("privateSession.lockAll", "/api/private-session/lock-all", {
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      annotations("lockAll", "Lock all private sessions", "Zero and forget every in-memory private session key."),
    ),
  )
  .add(
    HttpApiEndpoint.get("privateSession.metadata", "/api/private-session/:sessionID/metadata", {
      params: sessionParams,
      success: Schema.Struct({ data: PrivateSessionSchema.Metadata }),
      error: readErrors,
    }).annotateMerge(
      annotations("metadata", "Read private session metadata", "Decrypt and return metadata for an unlocked session."),
    ),
  )
  .add(
    HttpApiEndpoint.get("privateSession.messages", "/api/private-session/:sessionID/messages", {
      params: sessionParams,
      success: Schema.Struct({ data: Schema.Array(PrivateSessionSchema.MessageContent) }),
      error: readErrors,
    }).annotateMerge(
      annotations(
        "messages",
        "List private session messages",
        "Decrypt and return every message for an unlocked private session in sequence order.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.post("privateSession.appendMessage", "/api/private-session/:sessionID/messages", {
      params: sessionParams,
      payload: Schema.Struct({
        id: Schema.optional(Schema.String),
        role: PrivateSessionSchema.MessageRole,
        text: Schema.String,
        metadata: Schema.optional(Schema.Unknown),
        time: Schema.optional(Schema.Finite),
      }),
      success: Schema.Struct({ data: PrivateSessionSchema.MessageContent }),
      error: [...readErrors, ConflictError, InvalidRequestError],
    }).annotateMerge(
      annotations(
        "appendMessage",
        "Append private session message",
        "Encrypt and append one message to an unlocked private session.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.get("privateSession.export", "/api/private-session/:sessionID/export", {
      params: sessionParams,
      success: Schema.Struct({ data: PrivateSessionSchema.ExportBundle }),
      error: [PrivateSessionNotFoundError],
    }).annotateMerge(
      annotations(
        "export",
        "Export private session",
        "Return the ciphertext-only export bundle for a private session. Works while locked and performs no decryption.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.post("privateSession.import", "/api/private-session/import", {
      payload: Schema.Struct({ bundle: PrivateSessionSchema.ExportBundle }),
      success: Schema.Struct({ data: PrivateSessionSchema.Summary }),
      error: [ConflictError, InvalidRequestError],
    }).annotateMerge(
      annotations(
        "import",
        "Import private session",
        "Validate and insert a ciphertext-only export bundle. The imported session is locked.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.delete("privateSession.remove", "/api/private-session/:sessionID", {
      params: sessionParams,
      success: HttpApiSchema.NoContent,
      error: [PrivateSessionNotFoundError],
    }).annotateMerge(
      annotations(
        "remove",
        "Remove private session",
        "Permanently delete a private session, its messages, blobs and recovery key slot.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.post("privateSession.putBlob", "/api/private-session/:sessionID/blobs", {
      params: sessionParams,
      payload: Schema.Struct({
        id: Schema.optional(Schema.String),
        name: Schema.optional(Schema.String),
        mime: Schema.optional(Schema.String),
        metadata: Schema.optional(Schema.Unknown),
        data: Schema.String.annotate({ description: "Base64-encoded blob bytes." }),
      }),
      success: Schema.Struct({ data: PrivateSessionSchema.BlobInfo }),
      error: [...lockErrors, ConflictError, InvalidRequestError],
    }).annotateMerge(
      annotations(
        "putBlob",
        "Store private blob",
        "Encrypt and store an attachment blob for an unlocked private session.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.get("privateSession.listBlobs", "/api/private-session/:sessionID/blobs", {
      params: sessionParams,
      success: Schema.Struct({ data: Schema.Array(PrivateSessionSchema.BlobInfo) }),
      error: readErrors,
    }).annotateMerge(
      annotations("listBlobs", "List private blobs", "List an unlocked private session's encrypted blobs."),
    ),
  )
  .add(
    HttpApiEndpoint.get("privateSession.getBlob", "/api/private-session/:sessionID/blobs/:blobID", {
      params: { ...sessionParams, blobID: Schema.String },
      success: Schema.Struct({
        data: Schema.Struct({
          info: PrivateSessionSchema.BlobInfo,
          data: Schema.String.annotate({ description: "Base64-encoded blob bytes." }),
        }),
      }),
      error: blobReadErrors,
    }).annotateMerge(
      annotations(
        "getBlob",
        "Read private blob",
        "Decrypt and return one blob's metadata and bytes from an unlocked private session.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.delete("privateSession.removeBlob", "/api/private-session/:sessionID/blobs/:blobID", {
      params: { ...sessionParams, blobID: Schema.String },
      success: HttpApiSchema.NoContent,
      error: [...lockErrors, PrivateSessionBlobNotFoundError],
    }).annotateMerge(annotations("removeBlob", "Remove private blob", "Delete one blob from a private session.")),
  )
  .add(
    HttpApiEndpoint.post("privateSession.createRecovery", "/api/private-session/:sessionID/recovery", {
      params: sessionParams,
      payload: Schema.Struct({ password: Schema.String, ...KdfFields }),
      success: Schema.Struct({ data: Schema.Struct({ code: Schema.String }) }),
      error: [
        PrivateSessionNotFoundError,
        PrivateSessionInvalidPasswordError,
        PrivateSessionCorruptError,
        InvalidRequestError,
      ],
    }).annotateMerge(
      annotations(
        "createRecovery",
        "Create private session recovery code",
        "Create or replace the one recovery code that can reset a forgotten password.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.post("privateSession.recover", "/api/private-session/:sessionID/recover", {
      params: sessionParams,
      payload: Schema.Struct({
        recoveryCode: Schema.String,
        newPassword: Schema.String,
        ...KdfFields,
      }),
      success: HttpApiSchema.NoContent,
      error: [
        PrivateSessionNotFoundError,
        PrivateSessionInvalidRecoveryCodeError,
        PrivateSessionCorruptError,
        InvalidRequestError,
      ],
    }).annotateMerge(
      annotations(
        "recover",
        "Recover private session",
        "Use a recovery code to replace the session's password. The recovery code is consumed.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.post("privateSession.changePassword", "/api/private-session/:sessionID/password", {
      params: sessionParams,
      payload: Schema.Struct({
        oldPassword: Schema.String,
        newPassword: Schema.String,
        ...KdfFields,
      }),
      success: HttpApiSchema.NoContent,
      error: [
        PrivateSessionNotFoundError,
        PrivateSessionInvalidPasswordError,
        PrivateSessionCorruptError,
        InvalidRequestError,
      ],
    }).annotateMerge(
      annotations(
        "changePassword",
        "Change private session password",
        "Re-wrap the private session's data key under a new password.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.post("privateSession.rotate", "/api/private-session/:sessionID/rotate", {
      params: sessionParams,
      payload: Schema.Struct({
        password: Schema.String,
        newPassword: Schema.optional(Schema.String),
        recoveryCode: Schema.optional(Schema.String),
        ...KdfFields,
      }),
      success: Schema.Struct({ data: PrivateSessionSchema.Summary }),
      error: [
        PrivateSessionNotFoundError,
        PrivateSessionInvalidPasswordError,
        PrivateSessionInvalidRecoveryCodeError,
        PrivateSessionCorruptError,
        InvalidRequestError,
      ],
    }).annotateMerge(
      annotations(
        "rotate",
        "Rotate private session key",
        "Generate a new data encryption key and re-encrypt the session, locking the session afterwards.",
      ),
    ),
  )
  .add(
    HttpApiEndpoint.post("privateSession.convert", "/api/private-session/convert", {
      payload: Schema.Struct({
        sessionID: Schema.String,
        password: Schema.String,
        day: Schema.optional(Schema.String),
        ...KdfFields,
      }),
      success: Schema.Struct({ data: PrivateSessionSchema.Summary }),
      error: [PrivateSessionNotFoundError, ConflictError, InvalidRequestError],
    }).annotateMerge(
      annotations(
        "convert",
        "Convert legacy session",
        "Move a regular plaintext session into the encrypted private store and delete its legacy rows.",
      ),
    ),
  )
