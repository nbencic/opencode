import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { PrivateSession } from "@opencode/core/session/private"
import { PrivateSessionBlobTable } from "@opencode/core/session/sql"
import { Vault } from "@opencode/core/session/vault"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const kdf = { memory: 1024, passes: 1, parallelism: 1 }
const bytes = (value: string) => new TextEncoder().encode(value)
const text = (value: Uint8Array) => new TextDecoder().decode(value)
const app = (dir: string) =>
  AppNodeBuilder.build(LayerNode.group([PrivateSession.node, Database.node]), [
    Global.node.replace(Global.layerWith({ data: path.join(dir, "data"), config: path.join(dir, "config") })),
    Database.node.replace(Database.configured({ path: path.join(dir, "data", "opencode.db") })),
  ])

const withDir = <A, E, R>(body: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-private-m2-")).path
    return yield* body(dir)
  })

const appTest = (name: string, body: (dir: string) => Effect.Effect<any, any, any>) =>
  it.effect(name, () => withDir((dir) => body(dir).pipe(Effect.provide(app(dir)))))
const dirTest = (name: string, body: (dir: string) => Effect.Effect<any, any, any>) =>
  it.effect(name, () => withDir(body))

const fail = <A, E, R>(effect: Effect.Effect<A, E, R>, tag: string) =>
  Effect.gen(function* () {
    const error = yield* effect.pipe(Effect.flip)
    expect((error as { _tag: string })._tag).toBe(tag)
    return error
  })

const createSession = (id: string, password = "pw") =>
  Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    yield* sessions.create({ id, password, title: "Private Title", directory: "/project", kdf })
    return sessions
  })

const createUnlocked = (id: string, options?: { password?: string; autoLockMs?: number }) =>
  Effect.gen(function* () {
    const password = options?.password ?? "pw"
    const sessions = yield* createSession(id, password)
    yield* sessions.unlock(id, password, options?.autoLockMs === undefined ? undefined : { autoLockMs: options.autoLockMs })
    return sessions
  })

describe("Vault M2 additions", () => {
  test("RECOVERY_CODE_BYTES and generateRecoveryCode", () => {
    expect(Vault.RECOVERY_CODE_BYTES).toBe(32)
    const first = Vault.generateRecoveryCode()
    const second = Vault.generateRecoveryCode()
    expect(first).toHaveLength(43)
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(first).not.toBe(second)
  })

  test("aad blob helpers produce exact context strings", () => {
    expect(Vault.aad.blobMetadata("s", "b")).toBe("private-session:s:blob:b:metadata")
    expect(Vault.aad.blobContent("s", "b")).toBe("private-session:s:blob:b:content")
  })

  test("seal/open round-trips raw bytes and wrong AAD fails", () => {
    const dek = Uint8Array.from({ length: 32 }, (_, i) => i)
    const data = Uint8Array.from({ length: 256 }, (_, i) => i)
    const envelope = Vault.seal(dek, Vault.aad.blobContent("s", "b"), data)
    expect(Array.from(Vault.open(dek, Vault.aad.blobContent("s", "b"), envelope))).toEqual(Array.from(data))
    let error: unknown
    try {
      Vault.open(dek, Vault.aad.blobContent("s", "other"), envelope)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(Vault.PasswordError)
    expect((error as { _tag: string })._tag).toBe("Vault.PasswordError")
  })
})

describe("PrivateSession blobs", () => {
  appTest("putBlob/getBlob round-trips text, binary 0..255, and empty data with exact BlobInfo", () =>
    Effect.gen(function* () {
      const sessions = yield* createUnlocked("ses_bytes")
      const textBytes = bytes("hello blob")
      const binaryBytes = Uint8Array.from({ length: 256 }, (_, i) => i)
      const textInfo = yield* sessions.putBlob({ sessionID: "ses_bytes", id: "blob_text", data: textBytes })
      const binaryInfo = yield* sessions.putBlob({ sessionID: "ses_bytes", id: "blob_binary", data: binaryBytes })
      const emptyInfo = yield* sessions.putBlob({ sessionID: "ses_bytes", id: "blob_empty", data: new Uint8Array(0) })
      expect(textInfo).toEqual({ id: "blob_text", sessionID: "ses_bytes", seq: 1, size: 10 })
      expect(Object.keys(textInfo).sort()).toEqual(["id", "seq", "sessionID", "size"])
      expect(binaryInfo.size).toBe(256)
      expect(emptyInfo.size).toBe(0)
      expect(Array.from((yield* sessions.getBlob("ses_bytes", "blob_text")).data)).toEqual(Array.from(textBytes))
      expect(Array.from((yield* sessions.getBlob("ses_bytes", "blob_binary")).data)).toEqual(Array.from(binaryBytes))
      const gotEmpty = yield* sessions.getBlob("ses_bytes", "blob_empty")
      expect(gotEmpty.data.byteLength).toBe(0)
      expect(gotEmpty.info).toEqual(emptyInfo)
    }),
  )

  appTest("putBlob generates unique ids and seq 1,2,3; listBlobs is ordered by seq without data", () =>
    Effect.gen(function* () {
      const sessions = yield* createUnlocked("ses_seq")
      const explicit = yield* sessions.putBlob({ sessionID: "ses_seq", id: "blob_explicit", data: bytes("one") })
      const second = yield* sessions.putBlob({ sessionID: "ses_seq", data: bytes("two") })
      const third = yield* sessions.putBlob({ sessionID: "ses_seq", data: bytes("three") })
      expect(explicit.id).toBe("blob_explicit")
      expect(second.id.length).toBeGreaterThan(0)
      expect(third.id.length).toBeGreaterThan(0)
      expect(second.id).not.toBe(third.id)
      expect([explicit.seq, second.seq, third.seq]).toEqual([1, 2, 3])
      const listed = yield* sessions.listBlobs("ses_seq")
      expect(listed.map((blob) => blob.id)).toEqual(["blob_explicit", second.id, third.id])
      expect(listed.map((blob) => blob.seq)).toEqual([1, 2, 3])
      expect(listed.every((blob) => !("data" in blob))).toBe(true)
    }),
  )

  appTest("optional name, mime, and metadata round-trip through getBlob and listBlobs", () =>
    Effect.gen(function* () {
      const sessions = yield* createUnlocked("ses_optional")
      const metadata = { note: "meta-marker", nested: [1, 2, 3] }
      const info = yield* sessions.putBlob({ sessionID: "ses_optional", id: "blob_meta", data: bytes("payload"), name: "report.txt", mime: "text/plain", metadata })
      expect(info).toEqual({ id: "blob_meta", sessionID: "ses_optional", seq: 1, size: 7, name: "report.txt", mime: "text/plain", metadata })
      const got = yield* sessions.getBlob("ses_optional", "blob_meta")
      expect(Object.keys(got).sort()).toEqual(["data", "info"])
      expect(got.info).toEqual(info)
      expect(yield* sessions.listBlobs("ses_optional")).toEqual([info])
      const emptyStrings = yield* sessions.putBlob({ sessionID: "ses_optional", data: bytes("x"), name: "", mime: "" })
      expect(emptyStrings.name).toBe("")
      expect(emptyStrings.mime).toBe("")
      expect((yield* sessions.listBlobs("ses_optional"))[1]).toEqual(emptyStrings)
    }),
  )

  appTest("putBlob error cases: missing, locked, invalid input, duplicate id", () =>
    Effect.gen(function* () {
      const sessions = yield* createSession("ses_locked")
      const notFound = yield* fail(sessions.putBlob({ sessionID: "ses_missing", data: bytes("x") }), "PrivateSession.NotFoundError")
      expect(notFound).toMatchObject({ sessionID: "ses_missing" })
      const locked = yield* fail(sessions.putBlob({ sessionID: "ses_locked", data: bytes("x") }), "PrivateSession.LockedError")
      expect(locked).toBeInstanceOf(PrivateSession.LockedError)
      expect(locked).toMatchObject({ sessionID: "ses_locked" })
      expect(yield* sessions.isUnlocked("ses_locked")).toBe(false)
      yield* sessions.unlock("ses_locked", "pw")
      const invalidCalls = [
        () => sessions.putBlob({ sessionID: "ses_locked", data: "not bytes" as unknown as Uint8Array }),
        () => sessions.putBlob({ sessionID: "ses_locked", data: bytes("x"), id: "" }),
        () => sessions.putBlob({ sessionID: "ses_locked", data: bytes("x"), name: 42 as unknown as string }),
        () => sessions.putBlob({ sessionID: "ses_locked", data: bytes("x"), mime: 42 as unknown as string }),
      ]
      for (const call of invalidCalls) {
        const error = yield* fail(call(), "PrivateSession.InvalidInputError")
        expect(error).toBeInstanceOf(PrivateSession.InvalidInputError)
      }
      const first = yield* sessions.putBlob({ sessionID: "ses_locked", id: "blob_dup", data: bytes("first") })
      const duplicate = yield* fail(sessions.putBlob({ sessionID: "ses_locked", id: "blob_dup", data: bytes("second") }), "PrivateSession.AlreadyExistsError")
      expect(duplicate).toBeInstanceOf(PrivateSession.AlreadyExistsError)
      expect(duplicate).toMatchObject({ id: "blob_dup" })
      const got = yield* sessions.getBlob("ses_locked", "blob_dup")
      expect(got.info).toEqual(first)
      expect(text(got.data)).toBe("first")
      expect(yield* sessions.listBlobs("ses_locked")).toHaveLength(1)
    }),
  )

  appTest("list/get/remove blob error cases: missing, locked, BlobNotFound", () =>
    Effect.gen(function* () {
      const sessions = yield* createUnlocked("ses_a")
      yield* sessions.create({ id: "ses_locked_ops", password: "pw", title: "L", directory: "/l", kdf })
      yield* createUnlocked("ses_b")
      yield* sessions.putBlob({ sessionID: "ses_a", id: "blob_a", data: bytes("secret") })
      const missing = [sessions.listBlobs("ses_missing"), sessions.getBlob("ses_missing", "blob_x"), sessions.removeBlob("ses_missing", "blob_x")]
      for (const operation of missing) {
        const error = yield* fail(operation, "PrivateSession.NotFoundError")
        expect(error).toMatchObject({ sessionID: "ses_missing" })
      }
      const locked = [sessions.listBlobs("ses_locked_ops"), sessions.getBlob("ses_locked_ops", "blob_x"), sessions.removeBlob("ses_locked_ops", "blob_x")]
      for (const operation of locked) {
        const error = yield* fail(operation, "PrivateSession.LockedError")
        expect(error).toBeInstanceOf(PrivateSession.LockedError)
        expect(error).toMatchObject({ sessionID: "ses_locked_ops" })
      }
      for (const blobID of ["blob_missing", "blob_a"]) {
        for (const call of [() => sessions.getBlob("ses_b", blobID), () => sessions.removeBlob("ses_b", blobID)]) {
          const error = yield* fail(call(), "PrivateSession.BlobNotFoundError")
          expect(error).toBeInstanceOf(PrivateSession.BlobNotFoundError)
          expect(error).toMatchObject({ sessionID: "ses_b", blobID })
        }
      }
      expect(yield* sessions.listBlobs("ses_a")).toHaveLength(1)
    }),
  )

  appTest("removeBlob deletes only the requested blob; remove deletes all session blobs", () =>
    Effect.gen(function* () {
      const sessions = yield* createUnlocked("ses_remove_blob")
      const one = yield* sessions.putBlob({ sessionID: "ses_remove_blob", id: "blob_one", data: bytes("one") })
      const two = yield* sessions.putBlob({ sessionID: "ses_remove_blob", id: "blob_two", data: bytes("two") })
      yield* sessions.removeBlob("ses_remove_blob", one.id)
      const missing = yield* fail(sessions.getBlob("ses_remove_blob", one.id), "PrivateSession.BlobNotFoundError")
      expect(missing).toMatchObject({ sessionID: "ses_remove_blob", blobID: "blob_one" })
      expect(yield* sessions.listBlobs("ses_remove_blob")).toEqual([two])
      expect(text((yield* sessions.getBlob("ses_remove_blob", two.id)).data)).toBe("two")
      yield* sessions.remove("ses_remove_blob")
      const listError = yield* fail(sessions.listBlobs("ses_remove_blob"), "PrivateSession.NotFoundError")
      expect(listError).toMatchObject({ sessionID: "ses_remove_blob" })
      const getError = yield* fail(sessions.getBlob("ses_remove_blob", two.id), "PrivateSession.NotFoundError")
      expect(getError).toMatchObject({ sessionID: "ses_remove_blob" })
      yield* createSession("ses_remove_blob")
      yield* sessions.unlock("ses_remove_blob", "pw")
      expect(yield* sessions.listBlobs("ses_remove_blob")).toEqual([])
    }),
  )

  appTest("swapped metadata or content envelopes report CorruptError", () =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      yield* sessions.create({ id: "ses_corrupt_a", password: "pw", title: "A", directory: "/a", kdf })
      yield* sessions.create({ id: "ses_corrupt_b", password: "pw", title: "B", directory: "/b", kdf })
      yield* sessions.unlock("ses_corrupt_a", "pw")
      yield* sessions.unlock("ses_corrupt_b", "pw")
      yield* sessions.putBlob({ sessionID: "ses_corrupt_a", id: "blob_a1", data: bytes("a1") })
      yield* sessions.putBlob({ sessionID: "ses_corrupt_a", id: "blob_a2", data: bytes("a2") })
      yield* sessions.putBlob({ sessionID: "ses_corrupt_b", id: "blob_b", data: bytes("b") })
      const database = yield* Database.Service
      const db = database.db
      const rowsFor = (id: string) => db.select().from(PrivateSessionBlobTable).where(eq(PrivateSessionBlobTable.id, id)).all()
      const rowA1 = (yield* rowsFor("blob_a1"))[0]!
      const rowA2 = (yield* rowsFor("blob_a2"))[0]!
      yield* db.update(PrivateSessionBlobTable).set({ metadata: rowA1.metadata }).where(eq(PrivateSessionBlobTable.id, "blob_b")).run()
      const listError = yield* fail(sessions.listBlobs("ses_corrupt_b"), "PrivateSession.CorruptError")
      expect(listError).toBeInstanceOf(PrivateSession.CorruptError)
      expect(listError).toMatchObject({ sessionID: "ses_corrupt_b" })
      const getError = yield* fail(sessions.getBlob("ses_corrupt_b", "blob_b"), "PrivateSession.CorruptError")
      expect(getError).toMatchObject({ sessionID: "ses_corrupt_b" })
      yield* sessions.removeBlob("ses_corrupt_b", "blob_b")
      expect(yield* sessions.listBlobs("ses_corrupt_b")).toEqual([])
      yield* db.update(PrivateSessionBlobTable).set({ content: rowA2.content }).where(eq(PrivateSessionBlobTable.id, "blob_a1")).run()
      expect(yield* sessions.listBlobs("ses_corrupt_a")).toHaveLength(2)
      const contentError = yield* fail(sessions.getBlob("ses_corrupt_a", "blob_a1"), "PrivateSession.CorruptError")
      expect(contentError).toMatchObject({ sessionID: "ses_corrupt_a" })
      yield* sessions.removeBlob("ses_corrupt_a", "blob_a1")
      expect(yield* sessions.listBlobs("ses_corrupt_a")).toHaveLength(1)
    }),
  )
})

describe("Export/import with blobs", () => {
  dirTest("export without blobs has exact M1 keys; import without or with empty blobs imports none", (dir) =>
    Effect.gen(function* () {
      const srcDir = (yield* tmpdirScoped("opencode-private-m2-")).path
      const bundle = yield* Effect.gen(function* () {
        const sessions = yield* createUnlocked("ses_no_blobs")
        yield* sessions.appendMessage({ sessionID: "ses_no_blobs", role: "user", text: "hello" })
        yield* sessions.lock("ses_no_blobs")
        return yield* sessions.export("ses_no_blobs")
      }).pipe(Effect.provide(app(srcDir)))
      expect(Object.keys(bundle).sort()).toEqual(["format", "keySlot", "messages", "metadata", "session", "version"])
      expect("blobs" in bundle).toBe(false)
      expect(bundle.format).toBe("opencode-private-session")
      expect(bundle.version).toBe(1)
      expect(bundle.session.id).toBe("ses_no_blobs")
      expect(bundle.messages).toHaveLength(1)
      yield* Effect.gen(function* () {
        const sessions = yield* PrivateSession.Service
        yield* sessions.import(bundle)
        expect((yield* sessions.unlock("ses_no_blobs", "pw")).title).toBe("Private Title")
        expect(yield* sessions.listBlobs("ses_no_blobs")).toEqual([])
        expect((yield* sessions.messages("ses_no_blobs")).length).toBe(1)
        yield* sessions.remove("ses_no_blobs")
        yield* sessions.import({ ...bundle, blobs: [] })
        yield* sessions.unlock("ses_no_blobs", "pw")
        expect(yield* sessions.listBlobs("ses_no_blobs")).toEqual([])
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  appTest("export with blobs while locked orders by seq and leaks no plaintext markers", () =>
    Effect.gen(function* () {
      const sessions = yield* createUnlocked("ses_export_blobs", { password: "PW_MARKER_export" })
      yield* sessions.putBlob({ sessionID: "ses_export_blobs", id: "blob_first", data: bytes("BLOB_CONTENT_MARKER_export"), name: "BLOB_NAME_MARKER_export", mime: "BLOB_MIME_MARKER_export", metadata: { tag: "BLOB_META_MARKER_export" } })
      yield* sessions.putBlob({ sessionID: "ses_export_blobs", id: "blob_second", data: bytes("BLOB_CONTENT_MARKER_second"), name: "BLOB_NAME_MARKER_second" })
      yield* sessions.lock("ses_export_blobs")
      const bundle = yield* sessions.export("ses_export_blobs")
      expect(bundle.blobs).toHaveLength(2)
      expect(bundle.blobs!.map((blob) => blob.id)).toEqual(["blob_first", "blob_second"])
      expect(bundle.blobs!.map((blob) => blob.seq)).toEqual([1, 2])
      for (const blob of bundle.blobs!) {
        expect(Object.keys(blob).sort()).toEqual(["content", "id", "metadata", "seq"])
        expect(Object.keys(blob.metadata).sort()).toEqual(["alg", "ciphertext", "nonce", "v"])
        expect(Object.keys(blob.content).sort()).toEqual(["alg", "ciphertext", "nonce", "v"])
        expect(blob.metadata).toMatchObject({ v: 1, alg: "aes-256-gcm" })
        expect(blob.content).toMatchObject({ v: 1, alg: "aes-256-gcm" })
      }
      const serialized = JSON.stringify(bundle)
      for (const marker of ["PW_MARKER_export", "BLOB_NAME_MARKER_export", "BLOB_MIME_MARKER_export", "BLOB_META_MARKER_export", "BLOB_CONTENT_MARKER_export", "BLOB_CONTENT_MARKER_second"]) {
        expect(serialized).not.toContain(marker)
      }
    }),
  )

  it.effect("import with blobs stays locked and restores identical info and bytes after unlock", () =>
    Effect.gen(function* () {
      const srcDir = (yield* tmpdirScoped("opencode-private-m2-")).path
      const exported = yield* Effect.gen(function* () {
        const sessions = yield* createUnlocked("ses_move", { password: "move-pw" })
        const textBytes = bytes("imported text payload")
        const binaryBytes = Uint8Array.from({ length: 32 }, (_, i) => 255 - i)
        const textInfo = yield* sessions.putBlob({ sessionID: "ses_move", id: "blob_move_text", data: textBytes, name: "notes.md", mime: "text/markdown", metadata: { source: "export-test" } })
        const binaryInfo = yield* sessions.putBlob({ sessionID: "ses_move", id: "blob_move_binary", data: binaryBytes })
        yield* sessions.appendMessage({ sessionID: "ses_move", role: "user", text: "message survives" })
        const summary = yield* sessions.get("ses_move")
        yield* sessions.lock("ses_move")
        const bundle = yield* sessions.export("ses_move")
        return { bundle, summary: summary!, infos: [textInfo, binaryInfo], textBytes, binaryBytes }
      }).pipe(Effect.provide(app(srcDir)))
      const dstDir = (yield* tmpdirScoped("opencode-private-m2-")).path
      yield* Effect.gen(function* () {
        const sessions = yield* PrivateSession.Service
        const imported = yield* sessions.import(exported.bundle)
        expect(imported).toEqual({ id: "ses_move", day: exported.summary.day, unlocked: false })
        expect(yield* sessions.isUnlocked("ses_move")).toBe(false)
        const locked = yield* fail(sessions.listBlobs("ses_move"), "PrivateSession.LockedError")
        expect(locked).toMatchObject({ sessionID: "ses_move" })
        expect((yield* sessions.unlock("ses_move", "move-pw")).title).toBe("Private Title")
        expect(yield* sessions.listBlobs("ses_move")).toEqual(exported.infos)
        const gotText = yield* sessions.getBlob("ses_move", "blob_move_text")
        expect(gotText.info).toEqual(exported.infos[0])
        expect(Array.from(gotText.data)).toEqual(Array.from(exported.textBytes))
        const gotBinary = yield* sessions.getBlob("ses_move", "blob_move_binary")
        expect(gotBinary.info).toEqual(exported.infos[1])
        expect(Array.from(gotBinary.data)).toEqual(Array.from(exported.binaryBytes))
        expect((yield* sessions.messages("ses_move")).map((message) => message.text)).toEqual(["message survives"])
      }).pipe(Effect.provide(app(dstDir)))
    }),
  )

  it.effect("import rejects bundles with duplicate blob ids or seqs with InvalidInputError", () =>
    Effect.gen(function* () {
      const srcDir = (yield* tmpdirScoped("opencode-private-m2-")).path
      const bundle = yield* Effect.gen(function* () {
        const sessions = yield* createUnlocked("ses_dup_bundle")
        yield* sessions.putBlob({ sessionID: "ses_dup_bundle", id: "blob_dup_1", data: bytes("one") })
        yield* sessions.putBlob({ sessionID: "ses_dup_bundle", id: "blob_dup_2", data: bytes("two") })
        yield* sessions.lock("ses_dup_bundle")
        return yield* sessions.export("ses_dup_bundle")
      }).pipe(Effect.provide(app(srcDir)))
      const dstDir = (yield* tmpdirScoped("opencode-private-m2-")).path
      yield* Effect.gen(function* () {
        const sessions = yield* PrivateSession.Service
        const blobs = bundle.blobs!
        expect(blobs).toHaveLength(2)
        const duplicateIds = { ...bundle, blobs: [blobs[0]!, { ...blobs[1]!, id: blobs[0]!.id }] }
        const idsError = yield* fail(sessions.import(duplicateIds), "PrivateSession.InvalidInputError")
        expect(idsError).toBeInstanceOf(PrivateSession.InvalidInputError)
        const duplicateSeqs = { ...bundle, blobs: [blobs[0]!, { ...blobs[1]!, seq: blobs[0]!.seq }] }
        yield* fail(sessions.import(duplicateSeqs), "PrivateSession.InvalidInputError")
        expect(yield* sessions.get("ses_dup_bundle")).toBeUndefined()
        const imported = yield* sessions.import(bundle)
        expect(imported.unlocked).toBe(false)
        yield* sessions.unlock("ses_dup_bundle", "pw")
        expect((yield* sessions.listBlobs("ses_dup_bundle")).map((blob) => blob.id)).toEqual(["blob_dup_1", "blob_dup_2"])
      }).pipe(Effect.provide(app(dstDir)))
    }),
  )

  it.effect("import rejects a bundle whose blob id already exists in the database", () =>
    Effect.gen(function* () {
      const srcDir = (yield* tmpdirScoped("opencode-private-m2-")).path
      const bundle = yield* Effect.gen(function* () {
        const sessions = yield* createUnlocked("ses_src_collision")
        yield* sessions.putBlob({ sessionID: "ses_src_collision", id: "blob_taken", data: bytes("from source") })
        yield* sessions.lock("ses_src_collision")
        return yield* sessions.export("ses_src_collision")
      }).pipe(Effect.provide(app(srcDir)))
      const dstDir = (yield* tmpdirScoped("opencode-private-m2-")).path
      yield* Effect.gen(function* () {
        const sessions = yield* createUnlocked("ses_dst_collision")
        yield* sessions.putBlob({ sessionID: "ses_dst_collision", id: "blob_taken", data: bytes("from dest") })
        const error = yield* fail(sessions.import(bundle), "PrivateSession.InvalidInputError")
        expect(error).toBeInstanceOf(PrivateSession.InvalidInputError)
        expect(yield* sessions.get("ses_src_collision")).toBeUndefined()
        expect(text((yield* sessions.getBlob("ses_dst_collision", "blob_taken")).data)).toBe("from dest")
      }).pipe(Effect.provide(app(dstDir)))
    }),
  )
})

describe("Blob at-rest invariant", () => {
  dirTest("blob name, mime, metadata, content, and password are not present at rest", (dir) =>
    Effect.gen(function* () {
      const markers = ["BLOB_AT_REST_NAME_MARKER_7Q", "BLOB_AT_REST_MIME_MARKER_7Q", "BLOB_AT_REST_META_MARKER_7Q", "BLOB_AT_REST_CONTENT_MARKER_7Q", "BLOB_AT_REST_PASSWORD_MARKER_7Q"]
      yield* Effect.gen(function* () {
        const sessions = yield* createUnlocked("ses_at_rest", { password: markers[4]! })
        yield* sessions.putBlob({ sessionID: "ses_at_rest", data: bytes(markers[3]!), name: markers[0]!, mime: markers[1]!, metadata: { marker: markers[2]! } })
        yield* sessions.lock("ses_at_rest")
      }).pipe(Effect.provide(app(dir)))
      const dataDir = path.join(dir, "data")
      const entries = fs.readdirSync(dataDir, { recursive: true }) as string[]
      const files = entries.filter((entry) => fs.statSync(path.join(dataDir, entry)).isFile())
      expect(files.length).toBeGreaterThan(0)
      const contents = files.map((file) => fs.readFileSync(path.join(dataDir, file)))
      expect(contents.reduce((total, content) => total + content.byteLength, 0)).toBeGreaterThan(0)
      for (const content of contents) {
        for (const marker of markers) expect(content.includes(Buffer.from(marker, "utf8"))).toBe(false)
      }
    }),
  )
})

describe("Auto-lock", () => {
  appTest("locks at autoLockMs; isUnlocked, list, get do not extend the timer", () =>
    Effect.gen(function* () {
      const sessions = yield* createSession("ses_auto")
      yield* createSession("ses_auto_non_activity")
      yield* sessions.unlock("ses_auto", "pw", { autoLockMs: 1000 })
      yield* sessions.unlock("ses_auto_non_activity", "pw", { autoLockMs: 1000 })
      expect(yield* sessions.isUnlocked("ses_auto")).toBe(true)
      yield* TestClock.adjust("600 millis")
      expect(yield* sessions.isUnlocked("ses_auto_non_activity")).toBe(true)
      expect(yield* sessions.list()).toHaveLength(2)
      expect(yield* sessions.get("ses_auto_non_activity")).toMatchObject({ unlocked: true })
      yield* TestClock.adjust("399 millis")
      expect(yield* sessions.isUnlocked("ses_auto")).toBe(true)
      expect(yield* sessions.isUnlocked("ses_auto_non_activity")).toBe(true)
      yield* TestClock.adjust("1 millis")
      expect(yield* sessions.isUnlocked("ses_auto")).toBe(false)
      expect(yield* sessions.isUnlocked("ses_auto_non_activity")).toBe(false)
      const locked = yield* fail(sessions.metadata("ses_auto"), "PrivateSession.LockedError")
      expect(locked).toBeInstanceOf(PrivateSession.LockedError)
      expect(locked).toMatchObject({ sessionID: "ses_auto" })
      expect(yield* sessions.get("ses_auto")).toMatchObject({ id: "ses_auto", unlocked: false })
      expect((yield* sessions.list()).find((summary) => summary.id === "ses_auto")?.unlocked).toBe(false)
    }),
  )

  appTest("metadata, messages, appendMessage, putBlob, listBlobs, getBlob, removeBlob, changePassword reset timer", () =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      const cycle = <A, E>(
        id: string,
        activity: (id: string) => Effect.Effect<A, E, never>,
        setup?: (id: string) => Effect.Effect<unknown, unknown, never>,
      ) =>
        Effect.gen(function* () {
          yield* sessions.create({ id, password: "pw", title: "Title", directory: "/project", kdf })
          yield* sessions.unlock(id, "pw", { autoLockMs: 1000 })
          if (setup) yield* setup(id)
          yield* TestClock.adjust("600 millis")
          yield* activity(id)
          yield* TestClock.adjust("600 millis")
          expect(yield* sessions.isUnlocked(id)).toBe(true)
          yield* TestClock.adjust("400 millis")
          expect(yield* sessions.isUnlocked(id)).toBe(false)
        })
      yield* cycle("ses_act_meta", (id) => sessions.metadata(id))
      yield* cycle("ses_act_messages", (id) => sessions.messages(id))
      yield* cycle("ses_act_append", (id) => sessions.appendMessage({ sessionID: id, role: "user", text: "hi" }))
      yield* cycle("ses_act_put", (id) => sessions.putBlob({ sessionID: id, data: bytes("put") }))
      yield* cycle("ses_act_list", (id) => sessions.listBlobs(id))
      yield* cycle(
        "ses_act_get",
        (id) => sessions.getBlob(id, "blob_get"),
        (id) => sessions.putBlob({ sessionID: id, id: "blob_get", data: bytes("get") }),
      )
      yield* cycle(
        "ses_act_remove_blob",
        (id) => sessions.removeBlob(id, "blob_remove"),
        (id) => sessions.putBlob({ sessionID: id, id: "blob_remove", data: bytes("remove") }),
      )
      yield* cycle("ses_act_change", (id) => sessions.changePassword({ sessionID: id, oldPassword: "pw", newPassword: "pw2", kdf }))
    }),
  )

  appTest("invalid autoLockMs is rejected with InvalidInputError and leaves fresh sessions locked", () =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      for (const [index, autoLockMs] of [0, -1, 1.5, Number.NaN].entries()) {
        const id = `ses_invalid_auto_${index}`
        yield* sessions.create({ id, password: "pw", title: "Title", directory: "/project", kdf })
        const error = yield* fail(sessions.unlock(id, "pw", { autoLockMs }), "PrivateSession.InvalidInputError")
        expect(error).toBeInstanceOf(PrivateSession.InvalidInputError)
        expect(yield* sessions.isUnlocked(id)).toBe(false)
        yield* fail(sessions.metadata(id), "PrivateSession.LockedError")
      }
    }),
  )

  appTest("re-unlocking without autoLockMs clears the timeout", () =>
    Effect.gen(function* () {
      const sessions = yield* createSession("ses_reunlock")
      yield* sessions.unlock("ses_reunlock", "pw", { autoLockMs: 1000 })
      yield* sessions.unlock("ses_reunlock", "pw")
      yield* TestClock.adjust("5000 millis")
      expect(yield* sessions.isUnlocked("ses_reunlock")).toBe(true)
      expect((yield* sessions.metadata("ses_reunlock")).title).toBe("Private Title")
      yield* sessions.unlock("ses_reunlock", "pw", { autoLockMs: 1000 })
      yield* sessions.unlock("ses_reunlock", "pw", { autoLockMs: undefined })
      yield* TestClock.adjust("5000 millis")
      expect(yield* sessions.isUnlocked("ses_reunlock")).toBe(true)
    }),
  )

  appTest("wrong-password unlock on an unlocked session leaves it unlocked and keeps the timer", () =>
    Effect.gen(function* () {
      const sessions = yield* createSession("ses_wrong_reunlock")
      yield* sessions.unlock("ses_wrong_reunlock", "pw", { autoLockMs: 1000 })
      const error = yield* fail(sessions.unlock("ses_wrong_reunlock", "wrong-password"), "PrivateSession.InvalidPasswordError")
      expect(error).toBeInstanceOf(PrivateSession.InvalidPasswordError)
      expect(yield* sessions.isUnlocked("ses_wrong_reunlock")).toBe(true)
      yield* TestClock.adjust("1000 millis")
      expect(yield* sessions.isUnlocked("ses_wrong_reunlock")).toBe(false)
    }),
  )

  appTest("lockAll locks every unlocked session and is idempotent", () =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      yield* sessions.lockAll()
      yield* sessions.create({ id: "ses_all_1", password: "pw", title: "One", directory: "/one", kdf })
      yield* sessions.create({ id: "ses_all_2", password: "pw", title: "Two", directory: "/two", kdf })
      yield* sessions.create({ id: "ses_all_locked", password: "pw", title: "Three", directory: "/three", kdf })
      yield* sessions.unlock("ses_all_1", "pw", { autoLockMs: 1000 })
      yield* sessions.unlock("ses_all_2", "pw")
      expect(yield* sessions.isUnlocked("ses_all_1")).toBe(true)
      expect(yield* sessions.isUnlocked("ses_all_2")).toBe(true)
      yield* sessions.lockAll()
      expect(yield* sessions.isUnlocked("ses_all_1")).toBe(false)
      expect(yield* sessions.isUnlocked("ses_all_2")).toBe(false)
      expect(yield* sessions.isUnlocked("ses_all_locked")).toBe(false)
      yield* fail(sessions.metadata("ses_all_1"), "PrivateSession.LockedError")
      yield* sessions.lockAll()
      yield* TestClock.adjust("5000 millis")
      expect(yield* sessions.isUnlocked("ses_all_1")).toBe(false)
      expect(yield* sessions.isUnlocked("ses_all_2")).toBe(false)
    }),
  )

  dirTest("a fresh service over the same directory starts locked", (dir) =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const sessions = yield* createSession("ses_restart")
        yield* sessions.unlock("ses_restart", "pw", { autoLockMs: 5000 })
        expect(yield* sessions.isUnlocked("ses_restart")).toBe(true)
      }).pipe(Effect.provide(app(dir)))
      yield* Effect.gen(function* () {
        const sessions = yield* PrivateSession.Service
        expect(yield* sessions.isUnlocked("ses_restart")).toBe(false)
        expect(yield* sessions.get("ses_restart")).toMatchObject({ id: "ses_restart", unlocked: false })
        expect((yield* sessions.list()).find((summary) => summary.id === "ses_restart")?.unlocked).toBe(false)
        yield* fail(sessions.metadata("ses_restart"), "PrivateSession.LockedError")
        expect((yield* sessions.unlock("ses_restart", "pw")).title).toBe("Private Title")
      }).pipe(Effect.provide(app(dir)))
    }),
  )
})

describe("Recovery codes", () => {
  appTest("recovery errors: unknown session, wrong password, invalid kdf/salt, no recovery row", () =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      const missingCreate = yield* fail(sessions.createRecovery({ sessionID: "ses_missing", password: "pw", kdf }), "PrivateSession.NotFoundError")
      expect(missingCreate).toBeInstanceOf(PrivateSession.NotFoundError)
      expect(missingCreate).toMatchObject({ sessionID: "ses_missing" })
      const missingRecover = yield* fail(sessions.recover({ sessionID: "ses_missing", recoveryCode: "x", newPassword: "new", kdf }), "PrivateSession.NotFoundError")
      expect(missingRecover).toMatchObject({ sessionID: "ses_missing" })
      yield* sessions.create({ id: "ses_recovery_errors", password: "pw", title: "T", directory: "/p", kdf })
      const wrong = yield* fail(sessions.createRecovery({ sessionID: "ses_recovery_errors", password: "wrong", kdf }), "PrivateSession.InvalidPasswordError")
      expect(wrong).toBeInstanceOf(PrivateSession.InvalidPasswordError)
      yield* fail(sessions.createRecovery({ sessionID: "ses_recovery_errors", password: "", kdf }), "PrivateSession.InvalidPasswordError")
      yield* fail(sessions.createRecovery({ sessionID: "ses_recovery_errors", password: "pw", kdf: { memory: 0 } }), "PrivateSession.InvalidInputError")
      yield* fail(sessions.createRecovery({ sessionID: "ses_recovery_errors", password: "pw", kdf, salt: new Uint8Array(8) }), "PrivateSession.InvalidInputError")
      yield* fail(sessions.recover({ sessionID: "ses_recovery_errors", recoveryCode: "x".repeat(43), newPassword: "new", kdf }), "PrivateSession.InvalidRecoveryCodeError")
    }),
  )

  appTest("recover validates input, replaces the password, preserves data, and consumes the code", () =>
    Effect.gen(function* () {
      const sessions = yield* createSession("ses_recover_flow")
      yield* sessions.unlock("ses_recover_flow", "pw")
      yield* sessions.appendMessage({ sessionID: "ses_recover_flow", role: "user", text: "recoverable message" })
      yield* sessions.lock("ses_recover_flow")
      const created = yield* sessions.createRecovery({ sessionID: "ses_recover_flow", password: "pw", kdf })
      expect(created.code).toMatch(/^[A-Za-z0-9_-]{43}$/)
      yield* fail(sessions.recover({ sessionID: "ses_recover_flow", recoveryCode: "wrong-code", newPassword: "", kdf }), "PrivateSession.InvalidInputError")
      const wrongCode = yield* fail(sessions.recover({ sessionID: "ses_recover_flow", recoveryCode: "wrong-code", newPassword: "new-pw", kdf }), "PrivateSession.InvalidRecoveryCodeError")
      expect(wrongCode).toBeInstanceOf(PrivateSession.InvalidRecoveryCodeError)
      expect(wrongCode).toMatchObject({ sessionID: "ses_recover_flow" })
      yield* sessions.recover({ sessionID: "ses_recover_flow", recoveryCode: created.code, newPassword: "new-pw", kdf })
      expect(yield* sessions.isUnlocked("ses_recover_flow")).toBe(false)
      const oldPassword = yield* fail(sessions.unlock("ses_recover_flow", "pw"), "PrivateSession.InvalidPasswordError")
      expect(oldPassword).toBeInstanceOf(PrivateSession.InvalidPasswordError)
      expect((yield* sessions.unlock("ses_recover_flow", "new-pw")).title).toBe("Private Title")
      expect((yield* sessions.messages("ses_recover_flow")).map((message) => message.text)).toEqual(["recoverable message"])
      yield* fail(sessions.recover({ sessionID: "ses_recover_flow", recoveryCode: created.code, newPassword: "another-pw", kdf }), "PrivateSession.InvalidRecoveryCodeError")
    }),
  )

  appTest("createRecovery twice invalidates the first code", () =>
    Effect.gen(function* () {
      const sessions = yield* createSession("ses_two_codes")
      const first = yield* sessions.createRecovery({ sessionID: "ses_two_codes", password: "pw", kdf })
      const second = yield* sessions.createRecovery({ sessionID: "ses_two_codes", password: "pw", kdf })
      expect(first.code).toHaveLength(43)
      expect(second.code).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(first.code).not.toBe(second.code)
      yield* fail(sessions.recover({ sessionID: "ses_two_codes", recoveryCode: first.code, newPassword: "new-pw", kdf }), "PrivateSession.InvalidRecoveryCodeError")
      yield* sessions.recover({ sessionID: "ses_two_codes", recoveryCode: second.code, newPassword: "new-pw", kdf })
      expect((yield* sessions.unlock("ses_two_codes", "new-pw")).title).toBe("Private Title")
    }),
  )

  appTest("changePassword does not invalidate a previously created recovery code", () =>
    Effect.gen(function* () {
      const sessions = yield* createSession("ses_change_recovery")
      yield* sessions.unlock("ses_change_recovery", "pw")
      yield* sessions.appendMessage({ sessionID: "ses_change_recovery", role: "assistant", text: "still readable" })
      yield* sessions.lock("ses_change_recovery")
      const recovery = yield* sessions.createRecovery({ sessionID: "ses_change_recovery", password: "pw", kdf })
      yield* sessions.changePassword({ sessionID: "ses_change_recovery", oldPassword: "pw", newPassword: "pw2", kdf })
      yield* sessions.recover({ sessionID: "ses_change_recovery", recoveryCode: recovery.code, newPassword: "pw3", kdf })
      yield* fail(sessions.unlock("ses_change_recovery", "pw"), "PrivateSession.InvalidPasswordError")
      yield* fail(sessions.unlock("ses_change_recovery", "pw2"), "PrivateSession.InvalidPasswordError")
      expect((yield* sessions.unlock("ses_change_recovery", "pw3")).title).toBe("Private Title")
      expect((yield* sessions.messages("ses_change_recovery")).map((message) => message.text)).toEqual(["still readable"])
    }),
  )
})
