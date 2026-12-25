import { describe, expect } from "bun:test"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { PrivateSession } from "@opencode/core/session/private"
import {
  PrivateSessionBlobTable,
  PrivateSessionMessageTable,
  PrivateSessionRecoveryTable,
  PrivateSessionTable,
} from "@opencode/core/session/sql"
import { Vault } from "@opencode/core/session/vault"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { it } from "./lib/effect"
import { tmpdirScoped } from "./fixture/tmpdir"

const app = (dir: string) =>
  AppNodeBuilder.build(LayerNode.group([PrivateSession.node, Database.node]), [
    Global.node.replace(Global.layerWith({ data: path.join(dir, "data"), config: path.join(dir, "config") })),
    Database.node.replace(Database.configured({ path: path.join(dir, "data", "opencode.db") })),
  ])

const kdf = { memory: 1024, passes: 1, parallelism: 1 }
const password = "correct-password"
const sessionDay = "2025-06-15"
const textBytes = new TextEncoder().encode("PRIVATE_M3_ATTACHMENT_TEXT")
const binaryBytes = Uint8Array.from({ length: 256 }, (_, index) => index)

const defaultMetadata = {
  title: "PRIVATE_M3_TITLE",
  directory: "/project/private",
  model: { providerID: "prov", id: "model" },
  agent: "build",
  parentID: "ses_parent",
}

const seedData = (id: string, params = kdf) =>
  Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    yield* sessions.create({ ...defaultMetadata, id, password, day: sessionDay, kdf: params })
    yield* sessions.unlock(id, password)
    const message1 = yield* sessions.appendMessage({
      sessionID: id, id: "msg_user_1", role: "user", text: "private question", time: 1000,
    })
    const message2 = yield* sessions.appendMessage({
      sessionID: id, id: "msg_assistant_1", role: "assistant", text: "private answer",
      metadata: { model: "m1", tokens: 42 }, time: 2000,
    })
    const blob1 = yield* sessions.putBlob({
      sessionID: id, id: "blob_text_1", data: textBytes, name: "notes.txt", mime: "text/plain",
    })
    const blob2 = yield* sessions.putBlob({
      sessionID: id, id: "blob_binary_1", data: binaryBytes,
      name: "raw.bin", mime: "application/octet-stream", metadata: { marker: "binary metadata" },
    })
    return { sessions, message1, message2, blob1, blob2 }
  })

type ExpectedMessage = {
  id: string
  role: "user" | "assistant" | "system"
  text: string
  time: number
  metadata?: unknown
}

type ExpectedBlob = {
  id: string
  sessionID: string
  seq: number
  size: number
  name?: string
  mime?: string
  metadata?: unknown
}

type Expected = {
  message1: ExpectedMessage
  message2: ExpectedMessage
  blob1: ExpectedBlob
  blob2: ExpectedBlob
}

const expectReadable = (id: string, expected: Expected) =>
  Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    expect(yield* sessions.metadata(id)).toEqual(defaultMetadata)
    expect(yield* sessions.messages(id)).toEqual([expected.message1, expected.message2])
    const messageIDs = (yield* sessions.messages(id)).map((message) => message.id)
    expect(messageIDs).toEqual(["msg_user_1", "msg_assistant_1"])
    const infos = yield* sessions.listBlobs(id)
    expect(infos).toEqual([expected.blob1, expected.blob2])
    const blobSeqs = infos.map((info) => ({ id: info.id, seq: info.seq }))
    expect(blobSeqs).toEqual([
      { id: "blob_text_1", seq: 1 },
      { id: "blob_binary_1", seq: 2 },
    ])
    const text = yield* sessions.getBlob(id, "blob_text_1")
    expect(text.info).toEqual(expected.blob1)
    expect(Buffer.compare(Buffer.from(text.data), Buffer.from(textBytes))).toBe(0)
    const binary = yield* sessions.getBlob(id, "blob_binary_1")
    expect(binary.info).toEqual(expected.blob2)
    expect(binary.data.byteLength).toBe(256)
    expect(Array.from(binary.data)).toEqual(Array.from(binaryBytes))
  })

const tamperEnvelope = (envelope: { v: 1; alg: "aes-256-gcm"; nonce: string; ciphertext: string }) =>
  Vault.encodeEnvelope({ ...envelope, ciphertext: Buffer.alloc(32, 7).toString("base64") })

const catchSync = (fn: () => unknown) => {
  try {
    fn()
    return undefined
  } catch (error) {
    return error
  }
}

describe("PrivateSession.rotate", () => {
  it.effect("fails with NotFoundError for an unknown session", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const sessions = yield* PrivateSession.Service
        const sessionID = "ses_rotate_missing"
        const error = yield* Effect.flip(sessions.rotate({ sessionID, password, kdf }))
        expect(error).toBeInstanceOf(PrivateSession.NotFoundError)
        expect(error).toMatchObject({ _tag: "PrivateSession.NotFoundError", sessionID })
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("rejects wrong and empty password without changing state", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_wrong_password"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.lock(id)
        const before = yield* seeded.sessions.export(id)

        const wrong = yield* Effect.flip(seeded.sessions.rotate({ sessionID: id, password: "wrong-password", kdf }))
        expect(wrong).toBeInstanceOf(PrivateSession.InvalidPasswordError)
        expect(wrong).toMatchObject({ _tag: "PrivateSession.InvalidPasswordError", sessionID: id })
        const empty = yield* Effect.flip(seeded.sessions.rotate({ sessionID: id, password: "", kdf }))
        expect(empty).toBeInstanceOf(PrivateSession.InvalidPasswordError)
        expect(empty).toMatchObject({ _tag: "PrivateSession.InvalidPasswordError", sessionID: id })

        expect(yield* seeded.sessions.export(id)).toEqual(before)
        yield* seeded.sessions.unlock(id, password)
        yield* expectReadable(id, seeded)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("returns the exact summary and locks an unlocked session after rotating all records", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_full"
        const seeded = yield* seedData(id)
        expect(yield* seeded.sessions.isUnlocked(id)).toBe(true)

        const rotated = yield* seeded.sessions.rotate({ sessionID: id, password, kdf })
        expect(rotated).toEqual({ id, day: sessionDay, unlocked: false })
        expect(yield* seeded.sessions.isUnlocked(id)).toBe(false)
        const metadataError = yield* Effect.flip(seeded.sessions.metadata(id))
        expect(metadataError).toBeInstanceOf(PrivateSession.LockedError)
        expect(metadataError).toMatchObject({ _tag: "PrivateSession.LockedError", sessionID: id })
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("preserves metadata, messages, blobs, ids and seqs after unlocking with the same password", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_preserve"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.rotate({ sessionID: id, password, kdf })
        yield* seeded.sessions.unlock(id, password)
        yield* expectReadable(id, seeded)

        const bundle = yield* seeded.sessions.export(id)
        expect(bundle.session).toEqual({ id, day: sessionDay })
        expect(bundle.messages.map((message) => ({ id: message.id, seq: message.seq }))).toEqual([
          { id: "msg_user_1", seq: 1 },
          { id: "msg_assistant_1", seq: 2 },
        ])
        expect(bundle.blobs?.map((blob) => ({ id: blob.id, seq: blob.seq }))).toEqual([
          { id: "blob_text_1", seq: 1 },
          { id: "blob_binary_1", seq: 2 },
        ])
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("generates a new DEK and the old DEK cannot open new envelopes", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_dek"
        const seeded = yield* seedData(id)
        const before = yield* seeded.sessions.export(id)
        const oldDek = Vault.unwrapKeySlot(id, before.keySlot, password)
        expect(oldDek.byteLength).toBe(32)
        expect(JSON.parse(Vault.openString(oldDek, Vault.aad.metadata(id), before.metadata))).toEqual(defaultMetadata)

        yield* seeded.sessions.rotate({ sessionID: id, password, kdf })

        const after = yield* seeded.sessions.export(id)
        const newDek = Vault.unwrapKeySlot(id, after.keySlot, password)
        expect(newDek.byteLength).toBe(32)
        expect(Buffer.from(newDek).equals(Buffer.from(oldDek))).toBe(false)
        expect(catchSync(() => Vault.open(oldDek, Vault.aad.metadata(id), after.metadata))).toBeInstanceOf(Vault.PasswordError)
        expect(after.metadata.ciphertext).not.toBe(before.metadata.ciphertext)
        for (const message of after.messages) {
          const previous = before.messages.find((entry) => entry.id === message.id)
          expect(previous).toBeDefined()
          expect(message.envelope.ciphertext).not.toBe(previous?.envelope.ciphertext)
          expect(catchSync(() => Vault.open(oldDek, Vault.aad.message(id, message.id), message.envelope))).toBeInstanceOf(
            Vault.PasswordError,
          )
        }
        for (const blob of after.blobs ?? []) {
          const previous = before.blobs?.find((entry) => entry.id === blob.id)
          expect(previous).toBeDefined()
          expect(blob.metadata.ciphertext).not.toBe(previous?.metadata.ciphertext)
          expect(blob.content.ciphertext).not.toBe(previous?.content.ciphertext)
        }
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("changes the password when newPassword is provided", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_new_password"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.rotate({ sessionID: id, password, newPassword: "new-password", kdf })

        const oldError = yield* Effect.flip(seeded.sessions.unlock(id, password))
        expect(oldError).toBeInstanceOf(PrivateSession.InvalidPasswordError)
        expect(oldError).toMatchObject({ _tag: "PrivateSession.InvalidPasswordError", sessionID: id })
        yield* seeded.sessions.unlock(id, "new-password")
        yield* expectReadable(id, seeded)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("keeps the existing password working when newPassword is omitted", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_keep_password"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.rotate({ sessionID: id, password, kdf })
        yield* seeded.sessions.unlock(id, password)
        yield* expectReadable(id, seeded)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("writes explicit kdf params and a 16-byte salt to the new key slot", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_explicit_kdf"
        const params = { memory: 2048, passes: 2, parallelism: 1 }
        const salt = Uint8Array.from({ length: 16 }, (_, index) => index + 1)
        const seeded = yield* seedData(id)
        const before = yield* seeded.sessions.export(id)

        yield* seeded.sessions.rotate({ sessionID: id, password, kdf: params, salt })

        const after = yield* seeded.sessions.export(id)
        expect(after.keySlot.params).toEqual(params)
        expect(after.keySlot.salt).toBe(Buffer.from(salt).toString("base64"))
        expect(after.keySlot.salt).not.toBe(before.keySlot.salt)
        yield* seeded.sessions.unlock(id, password)
        yield* expectReadable(id, seeded)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("keeps current kdf params and generates a fresh salt when kdf and salt are omitted", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_default_kdf"
        const params = { memory: 2048, passes: 2, parallelism: 1 }
        const seeded = yield* seedData(id, params)
        const before = yield* seeded.sessions.export(id)
        expect(before.keySlot.params).toEqual(params)

        yield* seeded.sessions.rotate({ sessionID: id, password })

        const after = yield* seeded.sessions.export(id)
        expect(after.keySlot.params).toEqual(params)
        expect(after.keySlot.salt).not.toBe(before.keySlot.salt)
        expect(Buffer.from(after.keySlot.salt, "base64").byteLength).toBe(16)
        yield* seeded.sessions.unlock(id, password)
        yield* expectReadable(id, seeded)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("rotates while locked and keeps the session locked", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_locked"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.lock(id)
        expect(yield* seeded.sessions.isUnlocked(id)).toBe(false)

        const rotated = yield* seeded.sessions.rotate({ sessionID: id, password, kdf })
        expect(rotated).toEqual({ id, day: sessionDay, unlocked: false })
        expect(yield* seeded.sessions.isUnlocked(id)).toBe(false)
        const metadataError = yield* Effect.flip(seeded.sessions.metadata(id))
        expect(metadataError).toBeInstanceOf(PrivateSession.LockedError)
        yield* seeded.sessions.unlock(id, password)
        yield* expectReadable(id, seeded)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("drops the keyring entry of an auto-lock unlock", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_auto_lock"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.lock(id)
        yield* seeded.sessions.unlock(id, password, { autoLockMs: 60_000 })
        expect(yield* seeded.sessions.isUnlocked(id)).toBe(true)

        yield* seeded.sessions.rotate({ sessionID: id, password, kdf })

        expect(yield* seeded.sessions.isUnlocked(id)).toBe(false)
        expect(yield* seeded.sessions.get(id)).toEqual({ id, day: sessionDay, unlocked: false })
        const metadataError = yield* Effect.flip(seeded.sessions.metadata(id))
        expect(metadataError).toBeInstanceOf(PrivateSession.LockedError)
        yield* seeded.sessions.unlock(id, password)
        yield* expectReadable(id, seeded)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("rejects invalid newPassword, kdf and salt without changing state", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_invalid_input"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.lock(id)
        const before = yield* seeded.sessions.export(id)

        for (const newPassword of ["", 123 as unknown as string]) {
          const error = yield* Effect.flip(seeded.sessions.rotate({ sessionID: id, password, newPassword, kdf }))
          expect(error).toBeInstanceOf(PrivateSession.InvalidInputError)
          expect(error).toMatchObject({ _tag: "PrivateSession.InvalidInputError" })
          expect(error).toHaveProperty("message")
        }
        const badMemory = yield* Effect.flip(seeded.sessions.rotate({ sessionID: id, password, kdf: { memory: 0 } }))
        expect(badMemory).toBeInstanceOf(PrivateSession.InvalidInputError)
        expect(badMemory).toMatchObject({ _tag: "PrivateSession.InvalidInputError" })
        const badPasses = yield* Effect.flip(seeded.sessions.rotate({ sessionID: id, password, kdf: { passes: 0 } }))
        expect(badPasses).toBeInstanceOf(PrivateSession.InvalidInputError)
        expect(badPasses).toMatchObject({ _tag: "PrivateSession.InvalidInputError" })
        const badSalt = yield* Effect.flip(
          seeded.sessions.rotate({ sessionID: id, password, kdf, salt: new Uint8Array(15) }),
        )
        expect(badSalt).toBeInstanceOf(PrivateSession.InvalidInputError)
        expect(badSalt).toMatchObject({ _tag: "PrivateSession.InvalidInputError" })

        expect(yield* seeded.sessions.export(id)).toEqual(before)
        yield* seeded.sessions.unlock(id, password)
        yield* expectReadable(id, seeded)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("fails with CorruptError on a corrupt metadata envelope and leaves the bundle unchanged", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_corrupt_metadata"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.lock(id)
        const initial = yield* seeded.sessions.export(id)
        const { db } = yield* Database.Service
        yield* db.update(PrivateSessionTable).set({ metadata: tamperEnvelope(initial.metadata) })
          .where(eq(PrivateSessionTable.id, id)).run()
        const before = yield* seeded.sessions.export(id)
        expect(before.metadata).not.toEqual(initial.metadata)

        const error = yield* Effect.flip(seeded.sessions.rotate({ sessionID: id, password, kdf }))
        expect(error).toBeInstanceOf(PrivateSession.CorruptError)
        expect(error).toMatchObject({ _tag: "PrivateSession.CorruptError", sessionID: id })
        expect(yield* seeded.sessions.export(id)).toEqual(before)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("fails with CorruptError on a corrupt message envelope and leaves the bundle unchanged", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_corrupt_message"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.lock(id)
        const initial = yield* seeded.sessions.export(id)
        const target = initial.messages.find((message) => message.id === "msg_assistant_1")
        expect(target).toBeDefined()
        const { db } = yield* Database.Service
        yield* db.update(PrivateSessionMessageTable).set({ envelope: tamperEnvelope(target!.envelope) })
          .where(eq(PrivateSessionMessageTable.id, "msg_assistant_1")).run()
        const before = yield* seeded.sessions.export(id)
        expect(before).not.toEqual(initial)

        const error = yield* Effect.flip(seeded.sessions.rotate({ sessionID: id, password, kdf }))
        expect(error).toBeInstanceOf(PrivateSession.CorruptError)
        expect(error).toMatchObject({ _tag: "PrivateSession.CorruptError", sessionID: id })
        expect(yield* seeded.sessions.export(id)).toEqual(before)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("fails with CorruptError on corrupt blob metadata or content and leaves the bundle unchanged", () =>
    Effect.gen(function* () {
      for (const field of ["metadata", "content"] as const) {
        const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
        yield* Effect.gen(function* () {
          const id = `ses_rotate_corrupt_blob_${field}`
          const seeded = yield* seedData(id)
          yield* seeded.sessions.lock(id)
          const initial = yield* seeded.sessions.export(id)
          const target = initial.blobs?.find((blob) => blob.id === "blob_text_1")
          expect(target).toBeDefined()
          const { db } = yield* Database.Service
          const tampered = tamperEnvelope(target![field])
          const query = field === "metadata"
            ? db.update(PrivateSessionBlobTable).set({ metadata: tampered })
            : db.update(PrivateSessionBlobTable).set({ content: tampered })
          yield* query.where(eq(PrivateSessionBlobTable.id, "blob_text_1")).run()
          const before = yield* seeded.sessions.export(id)
          expect(before).not.toEqual(initial)

          const error = yield* Effect.flip(seeded.sessions.rotate({ sessionID: id, password, kdf }))
          expect(error).toBeInstanceOf(PrivateSession.CorruptError)
          expect(error).toMatchObject({ _tag: "PrivateSession.CorruptError", sessionID: id })
          expect(yield* seeded.sessions.export(id)).toEqual(before)
        }).pipe(Effect.provide(app(dir)))
      }
    }),
  )

  it.effect("deletes the recovery row when no recoveryCode is provided", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_recovery_drop"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.lock(id)
        const { code } = yield* seeded.sessions.createRecovery({ sessionID: id, password, kdf })
        expect(typeof code).toBe("string")

        yield* seeded.sessions.rotate({ sessionID: id, password, newPassword: "second-password", kdf })
        expect(yield* seeded.sessions.isUnlocked(id)).toBe(false)
        const oldError = yield* Effect.flip(seeded.sessions.unlock(id, password))
        expect(oldError).toBeInstanceOf(PrivateSession.InvalidPasswordError)
        yield* seeded.sessions.unlock(id, "second-password")
        yield* expectReadable(id, seeded)
        yield* seeded.sessions.lock(id)

        const { db } = yield* Database.Service
        const rows = yield* db.select().from(PrivateSessionRecoveryTable)
          .where(eq(PrivateSessionRecoveryTable.session_id, id)).all()
        expect(rows).toEqual([])
        const recoverError = yield* Effect.flip(
          seeded.sessions.recover({ sessionID: id, recoveryCode: code, newPassword: "x", kdf }),
        )
        expect(recoverError).toBeInstanceOf(PrivateSession.InvalidRecoveryCodeError)
        expect(recoverError).toMatchObject({ _tag: "PrivateSession.InvalidRecoveryCodeError", sessionID: id })
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("keeps the same recovery code usable when recoveryCode is provided", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_recovery_keep"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.lock(id)
        const { code } = yield* seeded.sessions.createRecovery({ sessionID: id, password, kdf })

        yield* seeded.sessions.rotate({ sessionID: id, password, newPassword: "second-password",
          recoveryCode: code, kdf })
        expect(yield* seeded.sessions.isUnlocked(id)).toBe(false)
        yield* seeded.sessions.unlock(id, "second-password")
        yield* expectReadable(id, seeded)
        yield* seeded.sessions.lock(id)

        yield* seeded.sessions.recover({ sessionID: id, recoveryCode: code, newPassword: "third-password", kdf })
        const secondError = yield* Effect.flip(seeded.sessions.unlock(id, "second-password"))
        expect(secondError).toBeInstanceOf(PrivateSession.InvalidPasswordError)
        yield* seeded.sessions.unlock(id, "third-password")
        yield* expectReadable(id, seeded)
        yield* seeded.sessions.lock(id)

        const reuseError = yield* Effect.flip(
          seeded.sessions.recover({ sessionID: id, recoveryCode: code, newPassword: "fourth-password", kdf }),
        )
        expect(reuseError).toBeInstanceOf(PrivateSession.InvalidRecoveryCodeError)
        expect(reuseError).toMatchObject({ _tag: "PrivateSession.InvalidRecoveryCodeError", sessionID: id })
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("rejects a wrong recoveryCode and leaves session, password and recovery code working", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_recovery_wrong"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.lock(id)
        const { code } = yield* seeded.sessions.createRecovery({ sessionID: id, password, kdf })
        const before = yield* seeded.sessions.export(id)
        const { db } = yield* Database.Service
        const recoveryBefore = yield* db.select().from(PrivateSessionRecoveryTable)
          .where(eq(PrivateSessionRecoveryTable.session_id, id)).all()
        expect(recoveryBefore).toHaveLength(1)

        const error = yield* Effect.flip(
          seeded.sessions.rotate({ sessionID: id, password, newPassword: "second-password",
            recoveryCode: "WRONG_RECOVERY_CODE", kdf }),
        )
        expect(error).toBeInstanceOf(PrivateSession.InvalidRecoveryCodeError)
        expect(error).toMatchObject({ _tag: "PrivateSession.InvalidRecoveryCodeError", sessionID: id })

        expect(yield* seeded.sessions.export(id)).toEqual(before)
        const recoveryAfter = yield* db.select().from(PrivateSessionRecoveryTable)
          .where(eq(PrivateSessionRecoveryTable.session_id, id)).all()
        expect(recoveryAfter).toEqual(recoveryBefore)

        yield* seeded.sessions.unlock(id, password)
        yield* expectReadable(id, seeded)
        yield* seeded.sessions.lock(id)

        yield* seeded.sessions.recover({ sessionID: id, recoveryCode: code, newPassword: "third-password", kdf })
        yield* seeded.sessions.unlock(id, "third-password")
        yield* expectReadable(id, seeded)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("creates no recovery row when recoveryCode is provided but none existed", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        const id = "ses_rotate_recovery_absent"
        const seeded = yield* seedData(id)
        yield* seeded.sessions.lock(id)

        const rotated = yield* seeded.sessions.rotate({ sessionID: id, password,
          newPassword: "second-password", recoveryCode: "UNUSED_RECOVERY_CODE", kdf })
        expect(rotated).toEqual({ id, day: sessionDay, unlocked: false })

        const { db } = yield* Database.Service
        const rows = yield* db.select().from(PrivateSessionRecoveryTable)
          .where(eq(PrivateSessionRecoveryTable.session_id, id)).all()
        expect(rows).toEqual([])

        const recoverError = yield* Effect.flip(
          seeded.sessions.recover({ sessionID: id, recoveryCode: "UNUSED_RECOVERY_CODE",
            newPassword: "third-password", kdf }),
        )
        expect(recoverError).toBeInstanceOf(PrivateSession.InvalidRecoveryCodeError)
        expect(recoverError).toMatchObject({ _tag: "PrivateSession.InvalidRecoveryCodeError", sessionID: id })
        yield* seeded.sessions.unlock(id, "second-password")
        yield* expectReadable(id, seeded)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("exports a rotated session that imports and unlocks in a fresh data directory", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      const id = "ses_rotate_export_import"
      const exported = yield* Effect.gen(function* () {
        const seeded = yield* seedData(id)
        yield* seeded.sessions.rotate({ sessionID: id, password, newPassword: "new-password", kdf })
        const bundle = yield* seeded.sessions.export(id)
        expect(yield* seeded.sessions.isUnlocked(id)).toBe(false)
        return { bundle, message1: seeded.message1, message2: seeded.message2, blob1: seeded.blob1, blob2: seeded.blob2 }
      }).pipe(Effect.provide(app(dir)))

      const otherDir = (yield* tmpdirScoped("opencode-private-m3-import-")).path
      yield* Effect.gen(function* () {
        const sessions = yield* PrivateSession.Service
        const imported = yield* sessions.import(exported.bundle)
        expect(imported).toEqual({ id, day: sessionDay, unlocked: false })
        expect(yield* sessions.isUnlocked(id)).toBe(false)

        const oldError = yield* Effect.flip(sessions.unlock(id, password))
        expect(oldError).toBeInstanceOf(PrivateSession.InvalidPasswordError)
        yield* sessions.unlock(id, "new-password")
        yield* expectReadable(id, exported)
      }).pipe(Effect.provide(app(otherDir)))
    }),
  )
})
