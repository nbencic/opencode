export * as PrivateSessionSchema from "./private-session.js"

import { Schema } from "effect"

/** Argon2id parameters stored with every key slot so the cost can be raised later. */
export interface KdfParams extends Schema.Schema.Type<typeof KdfParams> {}
export const KdfParams = Schema.Struct({
  memory: Schema.Finite,
  passes: Schema.Finite,
  parallelism: Schema.Finite,
}).annotate({ identifier: "PrivateSession.KdfParams" })

/** One sealed record: AES-256-GCM ciphertext with its nonce. */
export interface Envelope extends Schema.Schema.Type<typeof Envelope> {}
export const Envelope = Schema.Struct({
  v: Schema.Literal(1),
  alg: Schema.Literal("aes-256-gcm"),
  nonce: Schema.String,
  ciphertext: Schema.String,
}).annotate({ identifier: "PrivateSession.Envelope" })

/** The password-protected wrapper around a session's random data encryption key. */
export interface KeySlot extends Schema.Schema.Type<typeof KeySlot> {}
export const KeySlot = Schema.Struct({
  v: Schema.Literal(1),
  alg: Schema.Literal("argon2id"),
  params: KdfParams,
  salt: Schema.String,
  dek: Envelope,
}).annotate({ identifier: "PrivateSession.KeySlot" })

export const MessageRole = Schema.Literals(["user", "assistant", "system"]).annotate({
  identifier: "PrivateSession.MessageRole",
})
export type MessageRole = typeof MessageRole.Type

/** Session metadata that lives only inside the encrypted metadata envelope. */
export interface Metadata extends Schema.Schema.Type<typeof Metadata> {}
export const Metadata = Schema.Struct({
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
}).annotate({ identifier: "PrivateSession.Metadata" })

/** Plaintext content of one encrypted message record. */
export interface MessageContent extends Schema.Schema.Type<typeof MessageContent> {}
export const MessageContent = Schema.Struct({
  id: Schema.String,
  role: MessageRole,
  text: Schema.String,
  time: Schema.Finite,
  metadata: Schema.optional(Schema.Unknown),
}).annotate({ identifier: "PrivateSession.MessageContent" })

/** What the session list may show while locked: no title, directory, model or counts. */
export interface Summary extends Schema.Schema.Type<typeof Summary> {}
export const Summary = Schema.Struct({
  id: Schema.String,
  day: Schema.String,
  unlocked: Schema.Boolean,
}).annotate({ identifier: "PrivateSession.Summary" })

/** Public description of one encrypted attachment blob. */
export interface BlobInfo extends Schema.Schema.Type<typeof BlobInfo> {}
export const BlobInfo = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
  seq: Schema.Finite,
  size: Schema.Finite,
  name: Schema.optional(Schema.String),
  mime: Schema.optional(Schema.String),
  metadata: Schema.optional(Schema.Unknown),
}).annotate({ identifier: "PrivateSession.BlobInfo" })

/** One encrypted blob in an export bundle: sealed metadata plus sealed raw bytes. */
export interface BlobEntry extends Schema.Schema.Type<typeof BlobEntry> {}
export const BlobEntry = Schema.Struct({
  id: Schema.String,
  seq: Schema.Finite,
  metadata: Envelope,
  content: Envelope,
}).annotate({ identifier: "PrivateSession.BlobEntry" })

/** Portable ciphertext-only bundle for encrypted session export and import. */
export interface ExportBundle extends Schema.Schema.Type<typeof ExportBundle> {}
export const ExportBundle = Schema.Struct({
  format: Schema.Literal("opencode-private-session"),
  version: Schema.Literal(1),
  session: Schema.Struct({ id: Schema.String, day: Schema.String }),
  keySlot: KeySlot,
  metadata: Envelope,
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      seq: Schema.Finite,
      envelope: Envelope,
    }),
  ),
  blobs: Schema.optional(Schema.Array(BlobEntry)),
}).annotate({ identifier: "PrivateSession.ExportBundle" })
