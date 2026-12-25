export * as Vault from "./vault.js"

import { argon2Sync, createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { Schema } from "effect"
import { PrivateSessionSchema } from "@opencode/schema/private-session"

export type KdfParams = PrivateSessionSchema.KdfParams
export type Envelope = PrivateSessionSchema.Envelope
export type KeySlot = PrivateSessionSchema.KeySlot

export const KDF_DEFAULTS: KdfParams = { memory: 65536, passes: 3, parallelism: 1 }
export const SALT_BYTES = 16
export const DEK_BYTES = 32
export const NONCE_BYTES = 12
export const TAG_BYTES = 16
export const RECOVERY_CODE_BYTES = 32

const ENVELOPE_VERSION = 1 as const
const ALGORITHM = "aes-256-gcm"
const KDF_ALGORITHM = "argon2id"

/** AEAD authentication failed: wrong password, key, AAD, or tampered ciphertext. */
export class PasswordError extends Schema.TaggedError<PasswordError>()("Vault.PasswordError", {
  message: Schema.String,
}) {}

/** Input is not a well-formed key slot, envelope, or parameter set. */
export class FormatError extends Schema.TaggedError<FormatError>()("Vault.FormatError", {
  message: Schema.String,
}) {}

const decodeEnvelopeSchema = Schema.decodeUnknownOption(PrivateSessionSchema.Envelope)
const decodeKeySlotSchema = Schema.decodeUnknownOption(PrivateSessionSchema.KeySlot)

const aad = {
  vault: (sessionID: string) => `private-session:${sessionID}:vault`,
  metadata: (sessionID: string) => `private-session:${sessionID}:metadata`,
  message: (sessionID: string, messageID: string) => `private-session:${sessionID}:message:${messageID}`,
  blobMetadata: (sessionID: string, blobID: string) => `private-session:${sessionID}:blob:${blobID}:metadata`,
  blobContent: (sessionID: string, blobID: string) => `private-session:${sessionID}:blob:${blobID}:content`,
}
export { aad }

/** A high-entropy recovery code: 32 random bytes as unpadded base64url (43 characters). */
export function generateRecoveryCode(): string {
  return randomBytes(RECOVERY_CODE_BYTES).toString("base64url")
}

function decodeBase64(value: string, expected: number | undefined, field: string): Buffer {
  const bytes = Buffer.from(value, "base64")
  if (bytes.toString("base64") !== value || (expected !== undefined && bytes.length !== expected)) {
    throw new FormatError({ message: `${field} is not valid base64 of the expected length` })
  }
  return bytes
}

function checkBytes(value: Uint8Array, expected: number, field: string) {
  if (!(value instanceof Uint8Array) || value.length !== expected) {
    throw new FormatError({ message: `${field} must be ${expected} bytes` })
  }
}

function checkParams(params: KdfParams) {
  for (const [name, value] of Object.entries(params) as [string, number][]) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new FormatError({ message: `${name} must be a positive integer` })
    }
  }
}

/** Argon2id with the stored parameters. Returns a 32-byte key. */
export function deriveKey(password: string, salt: Uint8Array, params: KdfParams): Uint8Array {
  checkBytes(salt, SALT_BYTES, "salt")
  checkParams(params)
  return Buffer.from(
    argon2Sync(KDF_ALGORITHM, {
      message: Buffer.from(password, "utf8"),
      nonce: Buffer.from(salt),
      parallelism: params.parallelism,
      tagLength: DEK_BYTES,
      memory: params.memory,
      passes: params.passes,
    }),
  )
}

/** Creates a per-session DEK and the password-protected key slot that wraps it. */
export function createKeySlot(
  sessionID: string,
  password: string,
  options: { params?: Partial<KdfParams>; salt?: Uint8Array; dek?: Uint8Array } = {},
): { keySlot: KeySlot; dek: Uint8Array } {
  const params = { ...KDF_DEFAULTS, ...options.params }
  checkParams(params)
  const salt = options.salt === undefined ? randomBytes(SALT_BYTES) : options.salt
  checkBytes(salt, SALT_BYTES, "salt")
  const dek = options.dek === undefined ? randomBytes(DEK_BYTES) : options.dek
  checkBytes(dek, DEK_BYTES, "dek")
  const kek = deriveKey(password, salt, params)
  try {
    const keySlot: KeySlot = {
      v: ENVELOPE_VERSION,
      alg: KDF_ALGORITHM,
      params,
      salt: Buffer.from(salt).toString("base64"),
      dek: seal(kek, aad.vault(sessionID), dek),
    }
    return { keySlot, dek }
  } finally {
    kek.fill(0)
  }
}

/** Recovers the session DEK from its key slot using the password. */
export function unwrapKeySlot(sessionID: string, keySlot: KeySlot, password: string): Uint8Array {
  const valid = decodeKeySlotSchema(keySlot)
  if (valid._tag === "None") throw new FormatError({ message: "malformed key slot" })
  const salt = decodeBase64(valid.value.salt, SALT_BYTES, "keySlot.salt")
  const kek = deriveKey(password, salt, valid.value.params)
  let dek: Uint8Array
  try {
    dek = open(kek, aad.vault(sessionID), valid.value.dek)
  } finally {
    kek.fill(0)
  }
  if (dek.length !== DEK_BYTES) {
    dek.fill(0)
    throw new FormatError({ message: "unwrapped key must be 32 bytes" })
  }
  return dek
}

/** Re-wraps the same DEK under a new password, optionally with new KDF parameters and salt. */
export function rewrapKeySlot(
  sessionID: string,
  keySlot: KeySlot,
  oldPassword: string,
  newPassword: string,
  options: { params?: Partial<KdfParams>; salt?: Uint8Array } = {},
): KeySlot {
  const dek = unwrapKeySlot(sessionID, keySlot, oldPassword)
  const params = options.params === undefined ? keySlot.params : { ...KDF_DEFAULTS, ...options.params }
  const salt = options.salt === undefined ? randomBytes(SALT_BYTES) : options.salt
  const next = createKeySlot(sessionID, newPassword, { params, salt, dek })
  dek.fill(0)
  return next.keySlot
}

/** AES-256-GCM with a fresh random nonce. */
export function seal(dek: Uint8Array, aad: string, plaintext: string | Uint8Array): Envelope {
  checkBytes(dek, DEK_BYTES, "dek")
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv(ALGORITHM, Buffer.from(dek), nonce, { authTagLength: TAG_BYTES })
  cipher.setAAD(Buffer.from(aad, "utf8"))
  const input = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : Buffer.from(plaintext)
  const ciphertext = Buffer.concat([cipher.update(input), cipher.final(), cipher.getAuthTag()])
  return {
    v: ENVELOPE_VERSION,
    alg: ALGORITHM,
    nonce: nonce.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  }
}

/** Opens a sealed record. Authentication failure (wrong key, AAD, or tampering) is a {@link PasswordError}. */
export function open(dek: Uint8Array, aad: string, envelope: Envelope): Uint8Array {
  checkBytes(dek, DEK_BYTES, "dek")
  const valid = decodeEnvelopeSchema(envelope)
  if (valid._tag === "None") throw new FormatError({ message: "malformed envelope" })
  const nonce = decodeBase64(valid.value.nonce, NONCE_BYTES, "envelope.nonce")
  const bytes = decodeBase64(valid.value.ciphertext, undefined, "envelope.ciphertext")
  if (bytes.length < TAG_BYTES) throw new FormatError({ message: "envelope ciphertext is too short" })
  const ciphertext = bytes.subarray(0, bytes.length - TAG_BYTES)
  const tag = bytes.subarray(bytes.length - TAG_BYTES)
  try {
    const decipher = createDecipheriv(ALGORITHM, Buffer.from(dek), nonce, { authTagLength: TAG_BYTES })
    decipher.setAAD(Buffer.from(aad, "utf8"))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new PasswordError({ message: "decryption failed" })
  }
}

export function openString(dek: Uint8Array, aad: string, envelope: Envelope): string {
  return new TextDecoder().decode(open(dek, aad, envelope))
}

export function sealJson(dek: Uint8Array, aad: string, value: unknown): Envelope {
  return seal(dek, aad, JSON.stringify(value))
}

export function openJson(dek: Uint8Array, aad: string, envelope: Envelope): unknown {
  const text = openString(dek, aad, envelope)
  try {
    return JSON.parse(text)
  } catch {
    throw new FormatError({ message: "decrypted record is not valid JSON" })
  }
}

export function encodeEnvelope(envelope: Envelope): string {
  return JSON.stringify(envelope)
}

export function decodeEnvelope(text: string): Envelope {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new FormatError({ message: "envelope is not valid JSON" })
  }
  const valid = decodeEnvelopeSchema(raw)
  if (valid._tag === "None") throw new FormatError({ message: "malformed envelope" })
  return valid.value
}

export function encodeKeySlot(keySlot: KeySlot): string {
  return JSON.stringify(keySlot)
}

export function decodeKeySlot(text: string): KeySlot {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new FormatError({ message: "key slot is not valid JSON" })
  }
  const valid = decodeKeySlotSchema(raw)
  if (valid._tag === "None") throw new FormatError({ message: "malformed key slot" })
  return valid.value
}
