import fs from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { PrivateSession } from "@opencode/core/session/private"
import { PrivateSessionMessageTable, PrivateSessionTable } from "@opencode/core/session/sql"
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

const scoped = <A, E, R>(run: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-private-")).path
    return yield* run(dir)
  })

const test = <E>(name: string, body: Effect.Effect<void, E, PrivateSession.Service | Database.Service>) =>
  it.effect(name, () =>
    scoped((dir) => body.pipe(Effect.provide(app(dir)))),
  )

const walkFiles = async (root: string): Promise<string[]> => {
  const entries = await fs.readdir(root, { withFileTypes: true })
  const nested = await Promise.all(
    entries.map((entry) => {
      const full = path.join(root, entry.name)
      if (entry.isDirectory()) return walkFiles(full)
      return Promise.resolve(entry.isFile() ? [full] : [])
    }),
  )
  return nested.flat()
}

describe("PrivateSession create", () => {
  test("returns a locked summary with today's UTC day and leaves the session locked", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const today = new Date().toISOString().slice(0, 10)
    const created = yield* sessions.create({ password: "pw", title: "T", directory: "/d", kdf })
    expect(created).toEqual({ id: created.id, day: today, unlocked: false })
    expect(typeof created.id).toBe("string")
    expect(created.id.length).toBeGreaterThan(0)
    expect(yield* sessions.isUnlocked(created.id)).toBe(false)
    const error = yield* sessions.metadata(created.id).pipe(Effect.flip)
    expect(error).toMatchObject({ _tag: "PrivateSession.LockedError", sessionID: created.id })
  }))

  test("retains an explicit id and day; get returns summaries and undefined when missing", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ id: "explicit-1", day: "2025-12-31", password: "pw", title: "T", directory: "/d", kdf })
    expect(created).toEqual({ id: "explicit-1", day: "2025-12-31", unlocked: false })
    expect(yield* sessions.get("explicit-1")).toEqual(created)
    expect(yield* sessions.get("missing-id")).toBeUndefined()
  }))

  test("rejects a duplicate explicit id with AlreadyExistsError carrying the id", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    yield* sessions.create({ id: "dup-1", password: "pw", title: "T", directory: "/d", kdf })
    const error = yield* sessions.create({ id: "dup-1", password: "pw", title: "Other", directory: "/e", kdf }).pipe(Effect.flip)
    expect(error).toMatchObject({ _tag: "PrivateSession.AlreadyExistsError", id: "dup-1" })
  }))

  test("rejects an empty password and an invalid day", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const empty = yield* sessions.create({ password: "", title: "T", directory: "/d", kdf }).pipe(Effect.flip)
    expect(empty._tag).toBe("PrivateSession.InvalidInputError")
    const badDay = yield* sessions.create({ password: "pw", title: "T", directory: "/d", day: "2025/01/01", kdf }).pipe(Effect.flip)
    expect(badDay._tag).toBe("PrivateSession.InvalidInputError")
    expect(yield* sessions.list()).toEqual([])
  }))

  test("round-trips optional metadata and omits absent optional fields", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const full = yield* sessions.create({ password: "pw", title: "Title", directory: "/work", kdf,
      model: { providerID: "openai", id: "gpt", variant: "high" }, agent: "build", parentID: "parent-1" })
    expect(yield* sessions.unlock(full.id, "pw")).toEqual({ title: "Title", directory: "/work",
      model: { providerID: "openai", id: "gpt", variant: "high" }, agent: "build", parentID: "parent-1" })
    const plain = yield* sessions.create({ password: "pw", title: "Plain", directory: "/plain", kdf })
    const metadata = yield* sessions.unlock(plain.id, "pw")
    expect(metadata).toEqual({ title: "Plain", directory: "/plain" })
    expect(Object.keys(metadata).sort()).toEqual(["directory", "title"])
  }))
})

describe("PrivateSession list", () => {
  test("orders day descending then id ascending and summaries contain only id, day, unlocked", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const seed = (id: string, day: string) => sessions.create({ id, day, password: "pw", title: "T", directory: "/d", kdf })
    yield* seed("z", "2025-01-01")
    yield* seed("m", "2025-03-01")
    yield* seed("a", "2025-01-01")
    yield* seed("b", "2025-02-01")
    expect((yield* sessions.list()).map((s) => s.id)).toEqual(["m", "b", "a", "z"])
    yield* sessions.unlock("z", "pw")
    const listed = yield* sessions.list()
    expect(listed).toEqual([
      { id: "m", day: "2025-03-01", unlocked: false }, { id: "b", day: "2025-02-01", unlocked: false },
      { id: "a", day: "2025-01-01", unlocked: false }, { id: "z", day: "2025-01-01", unlocked: true },
    ])
    for (const summary of listed) expect(Object.keys(summary).sort()).toEqual(["day", "id", "unlocked"])
  }))
})

describe("PrivateSession unlock and lock", () => {
  test("wrong password fails InvalidPasswordError, unknown session fails NotFoundError", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ password: "right", title: "T", directory: "/d", kdf })
    const wrong = yield* sessions.unlock(created.id, "wrong").pipe(Effect.flip)
    expect(wrong).toMatchObject({ _tag: "PrivateSession.InvalidPasswordError", sessionID: created.id })
    expect(yield* sessions.isUnlocked(created.id)).toBe(false)
    const locked = yield* sessions.metadata(created.id).pipe(Effect.flip)
    expect(locked._tag).toBe("PrivateSession.LockedError")
    const unknown = yield* sessions.unlock("missing", "pw").pipe(Effect.flip)
    expect(unknown).toMatchObject({ _tag: "PrivateSession.NotFoundError", sessionID: "missing" })
  }))

  test("unlock returns metadata and marks unlocked; lock re-locks and blocks operations", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ password: "pw", title: "T", directory: "/d", kdf })
    expect(yield* sessions.unlock(created.id, "pw")).toEqual({ title: "T", directory: "/d" })
    expect(yield* sessions.isUnlocked(created.id)).toBe(true)
    expect(yield* sessions.get(created.id)).toEqual({ ...created, unlocked: true })
    yield* sessions.lock(created.id)
    expect(yield* sessions.isUnlocked(created.id)).toBe(false)
    expect((yield* sessions.metadata(created.id).pipe(Effect.flip))._tag).toBe("PrivateSession.LockedError")
    expect((yield* sessions.messages(created.id).pipe(Effect.flip))._tag).toBe("PrivateSession.LockedError")
    const append = yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "hi" }).pipe(Effect.flip)
    expect(append._tag).toBe("PrivateSession.LockedError")
  }))

  test("lock on unknown or already-locked sessions is a no-op", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ password: "pw", title: "T", directory: "/d", kdf })
    yield* sessions.lock("missing")
    yield* sessions.lock(created.id)
    yield* sessions.unlock(created.id, "pw")
    yield* sessions.lock(created.id)
    yield* sessions.lock(created.id)
    expect(yield* sessions.isUnlocked(created.id)).toBe(false)
  }))

  test("metadata, messages and appendMessage on unknown sessions fail NotFoundError", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const meta = yield* sessions.metadata("missing").pipe(Effect.flip)
    expect(meta).toMatchObject({ _tag: "PrivateSession.NotFoundError", sessionID: "missing" })
    expect((yield* sessions.messages("missing").pipe(Effect.flip))._tag).toBe("PrivateSession.NotFoundError")
    const append = yield* sessions.appendMessage({ sessionID: "missing", role: "user", text: "hi" }).pipe(Effect.flip)
    expect(append).toMatchObject({ _tag: "PrivateSession.NotFoundError", sessionID: "missing" })
  }))
})

describe("PrivateSession messages", () => {
  test("appendMessage returns content and messages returns all in seq order with exact content", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ password: "pw", title: "T", directory: "/d", kdf })
    yield* sessions.unlock(created.id, "pw")
    const first = yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "hello" })
    const second = yield* sessions.appendMessage({ sessionID: created.id, role: "assistant", text: "world" })
    const third = yield* sessions.appendMessage({ sessionID: created.id, role: "system", text: "note" })
    expect(first).toMatchObject({ role: "user", text: "hello" })
    expect(second).toMatchObject({ role: "assistant", text: "world" })
    expect(third).toMatchObject({ role: "system", text: "note" })
    const ids = [first.id, second.id, third.id]
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true)
    expect(new Set(ids).size).toBe(3)
    expect(Object.keys(first).sort()).toEqual(["id", "role", "text", "time"])
    expect(typeof first.time).toBe("number")
    expect(yield* sessions.messages(created.id)).toEqual([first, second, third])
  }))

  test("appendMessage honors explicit id, time and metadata", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ password: "pw", title: "T", directory: "/d", kdf })
    yield* sessions.unlock(created.id, "pw")
    const message = yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "with meta",
      id: "msg-1", time: 1700000000000, metadata: { source: "test", n: 1 } })
    expect(message).toEqual({ id: "msg-1", role: "user", text: "with meta", time: 1700000000000, metadata: { source: "test", n: 1 } })
    expect(yield* sessions.messages(created.id)).toEqual([message])
  }))

  test("appendMessage defaults time near Date.now() and omits absent metadata", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ password: "pw", title: "T", directory: "/d", kdf })
    yield* sessions.unlock(created.id, "pw")
    const before = Date.now()
    const message = yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "now" })
    const after = Date.now()
    expect(message.time).toBeGreaterThanOrEqual(before)
    expect(message.time).toBeLessThanOrEqual(after)
    expect("metadata" in message).toBe(false)
  }))

  test("rejects duplicate message ids and invalid roles", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ password: "pw", title: "T", directory: "/d", kdf })
    yield* sessions.unlock(created.id, "pw")
    yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "one", id: "dup-msg" })
    const dup = yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "two", id: "dup-msg" }).pipe(Effect.flip)
    expect(dup).toMatchObject({ _tag: "PrivateSession.AlreadyExistsError", id: "dup-msg" })
    const role = yield* sessions.appendMessage({ sessionID: created.id, role: "bogus" as any, text: "x" }).pipe(Effect.flip)
    expect(role._tag).toBe("PrivateSession.InvalidInputError")
    expect(yield* sessions.messages(created.id)).toHaveLength(1)
  }))
})

describe("PrivateSession restart and changePassword", () => {
  it.effect("a new service instance starts locked and unlocks with the original password and messages intact", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-")).path
      const saved = yield* Effect.gen(function* () {
        const sessions = yield* PrivateSession.Service
        const created = yield* sessions.create({ id: "restart-1", day: "2025-05-05", password: "pw", title: "T", directory: "/d", kdf })
        yield* sessions.unlock(created.id, "pw")
        yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "persisted" })
        yield* sessions.appendMessage({ sessionID: created.id, role: "assistant", text: "answer" })
        return { id: created.id, day: created.day, messages: yield* sessions.messages(created.id) }
      }).pipe(Effect.provide(app(dir)))
      yield* Effect.gen(function* () {
        const sessions = yield* PrivateSession.Service
        expect(yield* sessions.list()).toEqual([{ id: saved.id, day: saved.day, unlocked: false }])
        expect(yield* sessions.isUnlocked(saved.id)).toBe(false)
        expect((yield* sessions.metadata(saved.id).pipe(Effect.flip))._tag).toBe("PrivateSession.LockedError")
        expect(yield* sessions.unlock(saved.id, "pw")).toEqual({ title: "T", directory: "/d" })
        expect(yield* sessions.isUnlocked(saved.id)).toBe(true)
        expect(yield* sessions.messages(saved.id)).toEqual(saved.messages)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  test("changePassword rejects a wrong oldPassword, empty newPassword and unknown sessions", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ password: "right", title: "T", directory: "/d", kdf })
    const wrong = yield* sessions.changePassword({ sessionID: created.id, oldPassword: "wrong", newPassword: "new", kdf }).pipe(Effect.flip)
    expect(wrong).toMatchObject({ _tag: "PrivateSession.InvalidPasswordError", sessionID: created.id })
    const empty = yield* sessions.changePassword({ sessionID: created.id, oldPassword: "right", newPassword: "", kdf }).pipe(Effect.flip)
    expect(empty._tag).toBe("PrivateSession.InvalidInputError")
    expect((yield* sessions.unlock(created.id, "right")).title).toBe("T")
    const missing = yield* sessions.changePassword({ sessionID: "missing", oldPassword: "pw", newPassword: "new", kdf }).pipe(Effect.flip)
    expect(missing).toMatchObject({ _tag: "PrivateSession.NotFoundError", sessionID: "missing" })
  }))

  test("changePassword invalidates the old password, accepts the new one and keeps data readable", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ password: "old", title: "T", directory: "/d", kdf })
    yield* sessions.unlock(created.id, "old")
    const message = yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "keep" })
    yield* sessions.changePassword({ sessionID: created.id, oldPassword: "old", newPassword: "new", kdf })
    expect(yield* sessions.isUnlocked(created.id)).toBe(true)
    yield* sessions.lock(created.id)
    const oldErr = yield* sessions.unlock(created.id, "old").pipe(Effect.flip)
    expect(oldErr).toMatchObject({ _tag: "PrivateSession.InvalidPasswordError", sessionID: created.id })
    expect(yield* sessions.unlock(created.id, "new")).toEqual({ title: "T", directory: "/d" })
    expect(yield* sessions.metadata(created.id)).toEqual({ title: "T", directory: "/d" })
    expect(yield* sessions.messages(created.id)).toEqual([message])
    expect(yield* sessions.get(created.id)).toEqual({ ...created, unlocked: true })
  }))
})

describe("PrivateSession export and import", () => {
  test("export works while locked and returns an opaque bundle; unknown fails NotFoundError", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ id: "export-1", day: "2025-04-04", password: "export-pass", title: "EXPORT_TITLE_MARK",
      directory: "/EXPORT_DIR_MARK", kdf })
    yield* sessions.unlock(created.id, "export-pass")
    const first = yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "EXPORT_TEXT_ONE", metadata: { tag: "EXPORT_META_MARK" } })
    const second = yield* sessions.appendMessage({ sessionID: created.id, role: "assistant", text: "EXPORT_TEXT_TWO" })
    yield* sessions.lock(created.id)
    expect(yield* sessions.isUnlocked(created.id)).toBe(false)
    const bundle = yield* sessions.export(created.id)
    expect(Object.keys(bundle).sort()).toEqual(["format", "keySlot", "messages", "metadata", "session", "version"])
    expect(bundle.format).toBe("opencode-private-session")
    expect(bundle.version).toBe(1)
    expect(bundle.session).toEqual({ id: created.id, day: created.day })
    expect(bundle.keySlot).toMatchObject({ v: 1, alg: "argon2id", params: kdf })
    expect(bundle.metadata).toMatchObject({ v: 1, alg: "aes-256-gcm" })
    expect(bundle.messages.map((m) => m.seq)).toEqual([1, 2])
    expect(bundle.messages.map((m) => m.id)).toEqual([first.id, second.id])
    for (const entry of bundle.messages) {
      expect(Object.keys(entry).sort()).toEqual(["envelope", "id", "seq"])
      expect(entry.envelope).toMatchObject({ v: 1, alg: "aes-256-gcm" })
    }
    const serialized = JSON.stringify(bundle)
    const markers = ["EXPORT_TITLE_MARK", "EXPORT_DIR_MARK", "EXPORT_TEXT_ONE", "EXPORT_TEXT_TWO", "EXPORT_META_MARK", "export-pass"]
    for (const marker of markers) expect(serialized.includes(marker)).toBe(false)
    const missing = yield* sessions.export("missing").pipe(Effect.flip)
    expect(missing).toMatchObject({ _tag: "PrivateSession.NotFoundError", sessionID: "missing" })
  }))

  it.effect("import into a fresh data dir stays locked, then unlocks with the original password", () =>
    Effect.gen(function* () {
      const saved = yield* scoped((dir) =>
        Effect.gen(function* () {
          const sessions = yield* PrivateSession.Service
          const created = yield* sessions.create({ id: "import-1", day: "2025-06-06", password: "secret-pw", title: "Import title",
            directory: "/import/dir", model: { providerID: "p", id: "m" }, kdf })
          yield* sessions.unlock(created.id, "secret-pw")
          const first = yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "hello import", metadata: { k: "v" } })
          const second = yield* sessions.appendMessage({ sessionID: created.id, role: "assistant", text: "reply" })
          return { bundle: yield* sessions.export(created.id), contents: [first, second] }
        }).pipe(Effect.provide(app(dir))),
      )
      yield* scoped((fresh) =>
        Effect.gen(function* () {
          const sessions = yield* PrivateSession.Service
          expect(yield* sessions.import(saved.bundle)).toEqual({ id: "import-1", day: "2025-06-06", unlocked: false })
          expect(yield* sessions.list()).toEqual([{ id: "import-1", day: "2025-06-06", unlocked: false }])
          expect(yield* sessions.isUnlocked("import-1")).toBe(false)
          expect((yield* sessions.metadata("import-1").pipe(Effect.flip))._tag).toBe("PrivateSession.LockedError")
          expect(yield* sessions.unlock("import-1", "secret-pw")).toEqual({ title: "Import title", directory: "/import/dir",
            model: { providerID: "p", id: "m" } })
          expect(yield* sessions.messages("import-1")).toEqual(saved.contents)
          yield* sessions.lock("import-1")
          expect((yield* sessions.unlock("import-1", "nope").pipe(Effect.flip))._tag).toBe("PrivateSession.InvalidPasswordError")
        }).pipe(Effect.provide(app(fresh))),
      )
    }),
  )

  it.effect("importing the same bundle twice fails AlreadyExistsError with the id", () =>
    Effect.gen(function* () {
      const bundle = yield* scoped((dir) =>
        Effect.gen(function* () {
          const sessions = yield* PrivateSession.Service
          const created = yield* sessions.create({ id: "dup-import", password: "pw", title: "T", directory: "/d", kdf })
          return yield* sessions.export(created.id)
        }).pipe(Effect.provide(app(dir))),
      )
      yield* scoped((fresh) =>
        Effect.gen(function* () {
          const sessions = yield* PrivateSession.Service
          expect((yield* sessions.import(bundle)).id).toBe("dup-import")
          const error = yield* sessions.import(bundle).pipe(Effect.flip)
          expect(error).toMatchObject({ _tag: "PrivateSession.AlreadyExistsError", id: "dup-import" })
          expect(yield* sessions.list()).toHaveLength(1)
        }).pipe(Effect.provide(app(fresh))),
      )
    }),
  )

  test("import rejects malformed bundles with InvalidInputError", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const bad = yield* sessions.import({ format: "nope" } as any).pipe(Effect.flip)
    expect(bad._tag).toBe("PrivateSession.InvalidInputError")
    const partial = yield* sessions.import({ format: "opencode-private-session", version: 1, session: { id: "x", day: "2025-01-01" } } as any).pipe(Effect.flip)
    expect(partial._tag).toBe("PrivateSession.InvalidInputError")
    expect(yield* sessions.list()).toEqual([])
  }))
})

describe("PrivateSession remove and cross-session corruption", () => {
  test("remove deletes session and messages and frees the id for re-import or re-create", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const created = yield* sessions.create({ id: "remove-1", day: "2025-07-07", password: "pw", title: "T", directory: "/d", kdf })
    yield* sessions.unlock(created.id, "pw")
    const message = yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "keep me", id: "remove-msg" })
    const bundle = yield* sessions.export(created.id)
    yield* sessions.remove(created.id)
    expect(yield* sessions.get(created.id)).toBeUndefined()
    expect(yield* sessions.unlock(created.id, "pw").pipe(Effect.flip)).toMatchObject({ _tag: "PrivateSession.NotFoundError", sessionID: created.id })
    expect(yield* sessions.messages(created.id).pipe(Effect.flip)).toMatchObject({ _tag: "PrivateSession.NotFoundError", sessionID: created.id })
    expect(yield* sessions.list()).toEqual([])
    expect(yield* sessions.remove("missing").pipe(Effect.flip)).toMatchObject({ _tag: "PrivateSession.NotFoundError", sessionID: "missing" })
    expect(yield* sessions.import(bundle)).toEqual({ id: "remove-1", day: "2025-07-07", unlocked: false })
    yield* sessions.unlock("remove-1", "pw")
    expect(yield* sessions.messages("remove-1")).toEqual([message])
    yield* sessions.remove("remove-1")
    expect((yield* sessions.create({ id: "remove-1", password: "pw2", title: "T2", directory: "/d2", kdf })).id).toBe("remove-1")
  }))

  test("metadata copied from another session causes CorruptError", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const a = yield* sessions.create({ password: "pw-a", title: "A", directory: "/a", kdf })
    const b = yield* sessions.create({ password: "pw-b", title: "B", directory: "/b", kdf })
    yield* sessions.unlock(b.id, "pw-b")
    const { db } = yield* Database.Service
    const rows = yield* db.select().from(PrivateSessionTable).where(eq(PrivateSessionTable.id, a.id)).all()
    const metadataA = rows[0]!.metadata
    yield* db.update(PrivateSessionTable).set({ metadata: metadataA }).where(eq(PrivateSessionTable.id, b.id)).run()
    expect(yield* sessions.metadata(b.id).pipe(Effect.flip)).toMatchObject({ _tag: "PrivateSession.CorruptError", sessionID: b.id })
    yield* sessions.lock(b.id)
    expect(yield* sessions.unlock(b.id, "pw-b").pipe(Effect.flip)).toMatchObject({ _tag: "PrivateSession.CorruptError", sessionID: b.id })
    expect(yield* sessions.isUnlocked(b.id)).toBe(false)
    expect((yield* sessions.unlock(a.id, "pw-a")).title).toBe("A")
  }))

  test("message envelope copied from another session causes CorruptError", Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const a = yield* sessions.create({ password: "pw-a", title: "A", directory: "/a", kdf })
    const b = yield* sessions.create({ password: "pw-b", title: "B", directory: "/b", kdf })
    yield* sessions.unlock(a.id, "pw-a")
    yield* sessions.unlock(b.id, "pw-b")
    const msgA = yield* sessions.appendMessage({ sessionID: a.id, role: "user", text: "from A", id: "a-msg" })
    const msgB = yield* sessions.appendMessage({ sessionID: b.id, role: "user", text: "from B", id: "b-msg" })
    const { db } = yield* Database.Service
    const rows = yield* db.select().from(PrivateSessionMessageTable).where(eq(PrivateSessionMessageTable.id, msgA.id)).all()
    const envelopeA = rows[0]!.envelope
    yield* db.update(PrivateSessionMessageTable).set({ envelope: envelopeA }).where(eq(PrivateSessionMessageTable.id, msgB.id)).run()
    expect(yield* sessions.messages(b.id).pipe(Effect.flip)).toMatchObject({ _tag: "PrivateSession.CorruptError", sessionID: b.id })
    expect(yield* sessions.messages(a.id)).toEqual([msgA])
  }))
})

describe("PrivateSession at-rest invariant", () => {
  it.effect("no plaintext marker appears in any file in the data directory", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-")).path
      yield* Effect.gen(function* () {
        const sessions = yield* PrivateSession.Service
        const created = yield* sessions.create({ password: "PRIVATE_MARKER_PASSWORD_6b0e", title: "PRIVATE_MARKER_TITLE_7f3a",
          directory: "PRIVATE_MARKER_DIR_9c1b", kdf })
        yield* sessions.unlock(created.id, "PRIVATE_MARKER_PASSWORD_6b0e")
        yield* sessions.appendMessage({ sessionID: created.id, role: "user", text: "PRIVATE_MARKER_TEXT_2e8d",
          metadata: { note: "PRIVATE_MARKER_META_5a4c" } })
        yield* sessions.lock(created.id)
      }).pipe(Effect.provide(app(dir)))
      const files = yield* Effect.promise(() => walkFiles(path.join(dir, "data")))
      expect(files.some((file) => file.endsWith("opencode.db"))).toBe(true)
      const markers = ["PRIVATE_MARKER_TITLE_7f3a", "PRIVATE_MARKER_DIR_9c1b", "PRIVATE_MARKER_TEXT_2e8d",
        "PRIVATE_MARKER_META_5a4c", "PRIVATE_MARKER_PASSWORD_6b0e"]
      for (const file of files) {
        const content = yield* Effect.promise(() => fs.readFile(file))
        for (const marker of markers) expect(content.includes(Buffer.from(marker, "utf8"))).toBe(false)
      }
    }),
  )
})
