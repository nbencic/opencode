import { describe, expect } from "bun:test"
import { Database as BunDatabase } from "bun:sqlite"
import fs from "node:fs/promises"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ProjectTable } from "@opencode/core/project/sql"
import { PrivateSession } from "@opencode/core/session/private"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const KDF = { memory: 1024, passes: 1, parallelism: 1 }
const PASSWORD = "LEGACY_PASSWORD_MARKER"
const app = (dir: string) =>
  AppNodeBuilder.build(LayerNode.group([PrivateSession.node, Database.node]), [
    Global.node.replace(Global.layerWith({ data: path.join(dir, "data"), config: path.join(dir, "config") })),
    Database.node.replace(Database.configured({ path: path.join(dir, "data", "opencode.db") })),
  ])
const scenario = (name: string, body: (dir: string) => Effect.Effect<void, unknown, any>) =>
  it.effect(name, () => Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-private-convert-")).path
    yield* body(dir).pipe(Effect.provide(app(dir)))
  }))

const projectRow = (id = "proj_conv", worktree = "/project") => ({ id, worktree, sandboxes: [] })
const legacySessionRow = (overrides: Record<string, unknown> = {}) => ({
  id: "ses_conv1", project_id: "proj_conv", slug: "conv", directory: "/project", title: "LEGACY_TITLE_MARKER",
  version: "2.6.7", agent: "build", model: { providerID: "prov", id: "model" },
  time_created: Date.UTC(2025, 5, 15, 12, 0, 0), time_updated: Date.UTC(2025, 5, 15, 12, 0, 0), ...overrides,
})
const messageRow = (type: string, id: string, seq: number, data: unknown, time: number, sessionID = "ses_conv1") => ({
  id, session_id: sessionID, type, seq, time_created: time, time_updated: time, data,
})
const insertRow = (table: any, row: Record<string, unknown>) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.insert(table).values(row as never).run()
  })
const legacySnapshot = (id: string) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const session = yield* db.select().from(SessionTable).where(eq(SessionTable.id, id as never)).get()
    const messages = yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, id as never)).all()
    return { session, messages }
  })

// session_part has a composite primary key and no id column; populate its real columns (including ordinal).
const insertDummyPart = (dir: string) => {
  const database = new BunDatabase(path.join(dir, "data", "opencode.db"))
  try {
    database.exec("PRAGMA busy_timeout = 5000")
    const columns = database.query("PRAGMA table_info(session_part)").all() as {
      name: string; type: string; notnull: number; dflt_value: string | null
    }[]
    expect(columns.length).toBeGreaterThan(0)
    const names = new Set(columns.map((column) => column.name.toLowerCase()))
    expect(names.has("session_id")).toBe(true)
    expect(names.has("message_id")).toBe(true)
    expect(columns.some((column) => ["ordinal", "position", "index", "part_index"].includes(column.name.toLowerCase())))
      .toBe(true)
    const values: [string, string | number][] = columns.flatMap((column): [string, string | number][] => {
      const lower = column.name.toLowerCase()
      if (lower === "session_id" || lower.includes("session")) return [[column.name, "ses_conv1"]]
      if (lower === "message_id" || lower.includes("message")) return [[column.name, "msg_conv_assistant1"]]
      if (["ordinal", "position", "index", "part_index", "seq"].includes(lower)) return [[column.name, 0]]
      if (lower === "type") return [[column.name, "text"]]
      if (lower.includes("time")) return [[column.name, 1000]]
      if (["data", "part", "json"].includes(lower))
        return [[column.name, JSON.stringify({ type: "text", text: "LEGACY_PART_MARKER" })]]
      if (column.notnull && column.dflt_value === null)
        return [[column.name, /int|real|num/i.test(column.type) ? 0 : ""]]
      return []
    })
    const columnNames = values.map(([name]) => `"${name}"`).join(", ")
    database.query(`INSERT INTO session_part (${columnNames}) VALUES (${values.map(() => "?").join(", ")})`)
      .run(...values.map(([, value]) => value))
  } finally {
    database.close()
  }
}
const allRows = <T>(dir: string, query: string, ...params: (string | number | null)[]) => {
  const database = new BunDatabase(path.join(dir, "data", "opencode.db"))
  try {
    database.exec("PRAGMA busy_timeout = 5000")
    return database.query(query).all(...params) as T[]
  } finally {
    database.close()
  }
}
const countParts = (dir: string, sessionID: string, messageID: string) =>
  allRows<{ count: number }>(
    dir,
    "SELECT count(*) AS count FROM session_part WHERE session_id = ? AND message_id = ?",
    sessionID,
    messageID,
  )[0]?.count ?? 0

const listFiles = async (directory: string): Promise<string[]> => {
  const entries = await fs.readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(entries.map(async (entry) => {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) return listFiles(full)
    return entry.isFile() ? [full] : []
  }))
  return nested.flat()
}
const scan = (dir: string, markers: string[]) =>
  Effect.tryPromise(async () => {
    const files = await listFiles(path.join(dir, "data"))
    const hits: { file: string; marker: string }[] = []
    for (const file of files) {
      const bytes = await fs.readFile(file)
      for (const marker of markers) {
        if (bytes.indexOf(Buffer.from(marker, "utf8")) !== -1) hits.push({ file, marker })
      }
    }
    return { files, hits }
  })

const insertStandardLegacy = (dir: string) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.insert(ProjectTable).values(projectRow() as never).run()
    yield* db.insert(SessionTable).values(legacySessionRow() as never).run()
    const rows = [
      messageRow("user", "msg_conv_user1", 1,
        { text: "LEGACY_USER_MARKER", files: [], agents: [], skills: [], time: { created: 1000 } }, 1000),
      messageRow("assistant", "msg_conv_assistant1", 2, {
        agent: "build", model: { providerID: "prov", id: "model" }, time: { created: 2000 },
        content: [
          { type: "reasoning", text: "hidden reasoning" },
          { type: "text", text: "LEGACY_ASSISTANT_ONE" },
          { type: "text", text: "LEGACY_ASSISTANT_TWO" },
        ],
      }, 2000),
      messageRow("system", "msg_conv_system1", 3, { text: "LEGACY_SYSTEM_MARKER" }, 3000),
      messageRow("compaction", "msg_conv_compaction1", 4, { text: "LEGACY_COMPACTION_MARKER" }, 4000),
      messageRow("user", "msg_conv_user_empty", 5, { text: "" }, 5000),
      messageRow("assistant", "msg_conv_assistant_reasoning", 6,
        { content: [{ type: "reasoning", text: "ONLY_REASONING_MARKER" }] }, 6000),
      messageRow("user", "msg_conv_bad_data", 7, ["NOT_AN_OBJECT_MARKER"], 7000),
    ]
    for (const row of rows) yield* db.insert(SessionMessageTable).values(row as never).run()
    insertDummyPart(dir)
  })

const expectError = (effect: Effect.Effect<any, any, any>, type: any, tag: string) =>
  Effect.gen(function* () {
    const error = yield* effect.pipe(Effect.flip)
    expect(error).toBeInstanceOf(type)
    expect(error._tag).toBe(tag)
    return error
  })
const expectLocked = (effect: Effect.Effect<any, any, any>) =>
  expectError(effect, PrivateSession.LockedError, "PrivateSession.LockedError")
const expectInvalidInput = (effect: Effect.Effect<any, any, any>) =>
  expectError(effect, PrivateSession.InvalidInputError, "PrivateSession.InvalidInputError")
const expectInvalidWithoutChanges = (sessionID: string, call: (sessions: any) => Effect.Effect<any, any, any>) =>
  Effect.gen(function* () {
    const sessions = yield* PrivateSession.Service
    const before = yield* legacySnapshot(sessionID)
    expect(before.session).toBeDefined()
    expect(before.messages).toHaveLength(1)
    const listBefore = yield* sessions.list()
    yield* expectInvalidInput(call(sessions))
    expect(yield* legacySnapshot(sessionID)).toEqual(before)
    expect(yield* sessions.list()).toEqual(listBefore)
    expect(yield* sessions.get(sessionID)).toBeUndefined()
  })

const simpleLegacy = (id: string) =>
  Effect.gen(function* () {
    yield* insertRow(ProjectTable, projectRow(`proj_${id}`, `/project/${id}`))
    yield* insertRow(SessionTable, legacySessionRow({ id, project_id: `proj_${id}`, directory: `/project/${id}` }))
    yield* insertRow(SessionMessageTable, messageRow("user", `msg_${id}_user`, 1, { text: `${id}_MARKER` }, 1000, id))
  })

describe("PrivateSession.convert", () => {
  scenario("converts a legacy session into a locked private session with the expected summary", (dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      yield* insertStandardLegacy(dir)
      expect(yield* sessions.convert({ sessionID: "ses_conv1", password: PASSWORD, kdf: KDF }))
        .toEqual({ id: "ses_conv1", day: "2025-06-15", unlocked: false })
      const locked = yield* expectLocked(sessions.metadata("ses_conv1"))
      expect(locked).toMatchObject({ sessionID: "ses_conv1" })
      expect(yield* sessions.isUnlocked("ses_conv1")).toBe(false)
      expect(yield* sessions.get("ses_conv1")).toEqual({ id: "ses_conv1", day: "2025-06-15", unlocked: false })
    }),
  )

  scenario("unlocks a converted session with its password and maps metadata and messages", (dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      yield* insertStandardLegacy(dir)
      yield* sessions.convert({ sessionID: "ses_conv1", password: PASSWORD, kdf: KDF })
      const metadata = yield* sessions.unlock("ses_conv1", PASSWORD)
      expect(metadata).toEqual({
        title: "LEGACY_TITLE_MARKER", directory: "/project",
        model: { providerID: "prov", id: "model" }, agent: "build",
      })
      expect(Object.keys(metadata).sort()).toEqual(["agent", "directory", "model", "title"])
      expect("parentID" in metadata).toBe(false)
      const messages = yield* sessions.messages("ses_conv1")
      expect(messages).toEqual([
        { id: "msg_conv_user1", role: "user", text: "LEGACY_USER_MARKER", time: 1000 },
        { id: "msg_conv_assistant1", role: "assistant", text: "LEGACY_ASSISTANT_ONE\n\nLEGACY_ASSISTANT_TWO", time: 2000 },
        { id: "msg_conv_system1", role: "system", text: "LEGACY_SYSTEM_MARKER", time: 3000 },
      ])
      for (const message of messages) expect(Object.keys(message).sort()).toEqual(["id", "role", "text", "time"])
      const seqs = allRows<{ seq: number }>(
        dir, "SELECT seq FROM private_session_message WHERE session_id = ? ORDER BY seq ASC", "ses_conv1",
      ).map((row) => row.seq)
      expect(seqs).toEqual([1, 2, 3])
    }),
  )

  scenario("deletes legacy session, message, and part rows after conversion", (dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      const { db } = yield* Database.Service
      yield* insertStandardLegacy(dir)
      expect(allRows<{ session_id: string; message_id: string; ordinal: number }>(
        dir,
        "SELECT session_id, message_id, ordinal FROM session_part WHERE session_id = ? AND message_id = ?",
        "ses_conv1",
        "msg_conv_assistant1",
      )).toEqual([{ session_id: "ses_conv1", message_id: "msg_conv_assistant1", ordinal: 0 }])
      expect(countParts(dir, "ses_conv1", "msg_conv_assistant1")).toBe(1)
      yield* sessions.convert({ sessionID: "ses_conv1", password: PASSWORD, kdf: KDF })
      expect(yield* db.select().from(SessionTable).where(eq(SessionTable.id, "ses_conv1" as never)).all()).toEqual([])
      expect(
        yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, "ses_conv1" as never)).all(),
      ).toEqual([])
      expect(countParts(dir, "ses_conv1", "msg_conv_assistant1")).toBe(0)
    }),
  )

  scenario("rejects converting the same id again with AlreadyExistsError", (dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      yield* insertStandardLegacy(dir)
      yield* sessions.convert({ sessionID: "ses_conv1", password: PASSWORD, kdf: KDF })
      const error = yield* sessions.convert({ sessionID: "ses_conv1", password: PASSWORD, kdf: KDF }).pipe(Effect.flip)
      expect(error).toBeInstanceOf(PrivateSession.AlreadyExistsError)
      expect(error._tag).toBe("PrivateSession.AlreadyExistsError")
      expect(error).toMatchObject({ id: "ses_conv1" })
      expect(yield* sessions.list()).toEqual([{ id: "ses_conv1", day: "2025-06-15", unlocked: false }])
      expect((yield* sessions.unlock("ses_conv1", PASSWORD)).title).toBe("LEGACY_TITLE_MARKER")
    }),
  )

  scenario("keeps parentID and omits agent/model when legacy fields are null, and maps null title to empty", (dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      yield* insertRow(ProjectTable, projectRow("proj_meta", "/project/meta"))
      yield* insertRow(SessionTable, legacySessionRow({
        id: "ses_meta1", project_id: "proj_meta", slug: "meta1", directory: "/project/meta", title: "LEGACY_META_TITLE",
        agent: null, model: null, parent_id: "ses_parent",
        time_created: Date.UTC(2025, 0, 2, 3, 4, 5), time_updated: Date.UTC(2025, 0, 2, 3, 4, 5),
      }))
      yield* insertRow(SessionTable, legacySessionRow({
        id: "ses_null_title", project_id: "proj_meta", slug: "nulltitle", directory: "/project/null",
        title: null, agent: null, model: null, parent_id: null,
      }))
      expect(yield* sessions.convert({ sessionID: "ses_meta1", password: PASSWORD, kdf: KDF }))
        .toEqual({ id: "ses_meta1", day: "2025-01-02", unlocked: false })
      const metadata = yield* sessions.unlock("ses_meta1", PASSWORD)
      expect(metadata).toEqual({ title: "LEGACY_META_TITLE", directory: "/project/meta", parentID: "ses_parent" })
      expect(Object.keys(metadata).sort()).toEqual(["directory", "parentID", "title"])
      expect("agent" in metadata).toBe(false)
      expect("model" in metadata).toBe(false)
      yield* sessions.convert({ sessionID: "ses_null_title", password: PASSWORD, kdf: KDF })
      const nullMetadata = yield* sessions.unlock("ses_null_title", PASSWORD)
      expect(nullMetadata).toEqual({ title: "", directory: "/project/null" })
      expect(Object.keys(nullMetadata).sort()).toEqual(["directory", "title"])
      expect("parentID" in nullMetadata).toBe(false)
    }),
  )

  scenario("derives the day from UTC time_created and honors an explicit day override", (dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      yield* insertRow(ProjectTable, projectRow("proj_day", "/project/day"))
      yield* insertRow(SessionTable, legacySessionRow({
        id: "ses_day_utc", project_id: "proj_day", slug: "dayutc", directory: "/project/day",
        time_created: Date.UTC(2025, 11, 31, 23, 30, 0), time_updated: Date.UTC(2025, 11, 31, 23, 30, 0),
      }))
      yield* insertRow(SessionTable, legacySessionRow({
        id: "ses_day_explicit", project_id: "proj_day", slug: "dayexplicit", directory: "/project/day/explicit",
      }))
      expect(yield* sessions.convert({ sessionID: "ses_day_utc", password: PASSWORD, kdf: KDF }))
        .toEqual({ id: "ses_day_utc", day: "2025-12-31", unlocked: false })
      expect(yield* sessions.convert({ sessionID: "ses_day_explicit", password: PASSWORD, day: "2030-01-02", kdf: KDF }))
        .toEqual({ id: "ses_day_explicit", day: "2030-01-02", unlocked: false })
      expect(yield* sessions.get("ses_day_explicit"))
        .toEqual({ id: "ses_day_explicit", day: "2030-01-02", unlocked: false })
    }),
  )

  scenario("rejects a malformed day with InvalidInputError and leaves legacy rows unchanged", (dir) =>
    Effect.gen(function* () {
      yield* simpleLegacy("ses_bad_day")
      yield* expectInvalidWithoutChanges("ses_bad_day", (sessions) =>
        sessions.convert({ sessionID: "ses_bad_day", password: PASSWORD, day: "2025/06/15", kdf: KDF }),
      )
    }),
  )

  scenario("returns NotFoundError when the legacy session does not exist", (_dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      const error = yield* sessions.convert({ sessionID: "ses_missing", password: PASSWORD, kdf: KDF }).pipe(Effect.flip)
      expect(error).toBeInstanceOf(PrivateSession.NotFoundError)
      expect(error._tag).toBe("PrivateSession.NotFoundError")
      expect(error).toMatchObject({ sessionID: "ses_missing" })
      expect(yield* sessions.list()).toEqual([])
      expect(yield* sessions.get("ses_missing")).toBeUndefined()
    }),
  )

  scenario("rejects an empty password with InvalidInputError and leaves legacy rows unchanged", (dir) =>
    Effect.gen(function* () {
      yield* simpleLegacy("ses_empty_pw")
      yield* expectInvalidWithoutChanges("ses_empty_pw", (sessions) =>
        sessions.convert({ sessionID: "ses_empty_pw", password: "", kdf: KDF }),
      )
    }),
  )

  scenario("rejects conversion when a private session with the same id already exists", (dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      yield* insertRow(ProjectTable, projectRow("proj_dup", "/project/dup"))
      yield* sessions.create({
        id: "ses_dup", password: "PRIVATE_PASSWORD_DUP", title: "PRIVATE_TITLE_DUP", directory: "/private/dup", kdf: KDF,
      })
      yield* insertRow(SessionTable, legacySessionRow({
        id: "ses_dup", project_id: "proj_dup", slug: "dup", directory: "/project/dup", title: "LEGACY_TITLE_DUP",
      }))
      yield* insertRow(SessionMessageTable, messageRow("user", "msg_dup_user", 1, { text: "LEGACY_DUP_MARKER" }, 1000, "ses_dup"))
      const before = yield* legacySnapshot("ses_dup")
      expect(before.session).toBeDefined()
      const listBefore = yield* sessions.list()
      const error = yield* sessions.convert({ sessionID: "ses_dup", password: PASSWORD, kdf: KDF }).pipe(Effect.flip)
      expect(error).toBeInstanceOf(PrivateSession.AlreadyExistsError)
      expect(error._tag).toBe("PrivateSession.AlreadyExistsError")
      expect(error).toMatchObject({ id: "ses_dup" })
      expect(yield* legacySnapshot("ses_dup")).toEqual(before)
      expect(yield* sessions.list()).toEqual(listBefore)
      expect(yield* sessions.unlock("ses_dup", "PRIVATE_PASSWORD_DUP"))
        .toEqual({ title: "PRIVATE_TITLE_DUP", directory: "/private/dup" })
    }),
  )

  scenario("rejects invalid kdf parameters with InvalidInputError and leaves legacy rows unchanged", (dir) =>
    Effect.gen(function* () {
      yield* simpleLegacy("ses_bad_kdf")
      yield* expectInvalidWithoutChanges("ses_bad_kdf", (sessions) =>
        sessions.convert({ sessionID: "ses_bad_kdf", password: PASSWORD, kdf: { memory: 0, passes: 1, parallelism: 1 } }),
      )
    }),
  )

  scenario("keeps converted sessions locked until unlocked and supports lock/unlock cycles", (dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      yield* insertStandardLegacy(dir)
      yield* sessions.convert({ sessionID: "ses_conv1", password: PASSWORD, kdf: KDF })
      expect(yield* sessions.isUnlocked("ses_conv1")).toBe(false)
      yield* expectLocked(sessions.metadata("ses_conv1"))
      yield* expectLocked(sessions.messages("ses_conv1"))
      const wrong = yield* sessions.unlock("ses_conv1", "WRONG_PASSWORD_MARKER").pipe(Effect.flip)
      expect(wrong).toBeInstanceOf(PrivateSession.InvalidPasswordError)
      expect(wrong._tag).toBe("PrivateSession.InvalidPasswordError")
      expect(wrong).toMatchObject({ sessionID: "ses_conv1" })
      expect(yield* sessions.isUnlocked("ses_conv1")).toBe(false)
      const metadata = yield* sessions.unlock("ses_conv1", PASSWORD)
      expect(metadata.title).toBe("LEGACY_TITLE_MARKER")
      expect(yield* sessions.isUnlocked("ses_conv1")).toBe(true)
      const messages = yield* sessions.messages("ses_conv1")
      expect(messages).toHaveLength(3)
      yield* sessions.lock("ses_conv1")
      expect(yield* sessions.isUnlocked("ses_conv1")).toBe(false)
      yield* expectLocked(sessions.metadata("ses_conv1"))
      expect(yield* sessions.unlock("ses_conv1", PASSWORD)).toEqual(metadata)
      expect(yield* sessions.messages("ses_conv1")).toEqual(messages)
    }),
  )

  scenario("leaves no legacy plaintext markers in any data directory file after conversion", (dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      const title = "LEGACY_TITLE_MARKER_AT_REST"
      const userText = "LEGACY_USER_MARKER_AT_REST"
      const assistantOne = "LEGACY_ASSISTANT_ONE_AT_REST"
      const assistantTwo = "LEGACY_ASSISTANT_TWO_AT_REST"
      const systemText = "LEGACY_SYSTEM_MARKER_AT_REST"
      const password = "LEGACY_PASSWORD_MARKER_AT_REST"
      yield* insertRow(ProjectTable, projectRow("proj_scan", "/project/scan"))
      yield* insertRow(SessionTable, legacySessionRow({
        id: "ses_scan", project_id: "proj_scan", slug: "scan", directory: "/project/scan", title,
      }))
      yield* insertRow(SessionMessageTable, messageRow("user", "msg_scan_user", 1, { text: userText }, 1000, "ses_scan"))
      yield* insertRow(SessionMessageTable, messageRow("assistant", "msg_scan_assistant", 2, {
        agent: "build", model: { providerID: "prov", id: "model" }, time: { created: 2000 },
        content: [
          { type: "reasoning", text: "hidden reasoning" },
          { type: "text", text: assistantOne },
          { type: "text", text: assistantTwo },
        ],
      }, 2000, "ses_scan"))
      yield* insertRow(SessionMessageTable, messageRow("system", "msg_scan_system", 3, { text: systemText }, 3000, "ses_scan"))
      const before = yield* scan(dir, [title, userText, assistantOne, assistantTwo, systemText])
      expect(before.files.some((file) => path.basename(file) === "opencode.db")).toBe(true)
      for (const marker of [title, userText, assistantOne, assistantTwo, systemText]) {
        expect(before.hits.some((hit) => hit.marker === marker)).toBe(true)
      }
      yield* sessions.convert({ sessionID: "ses_scan", password, kdf: KDF })
      const after = yield* scan(dir, [title, userText, assistantOne, assistantTwo, systemText, password])
      expect(after.files.length).toBeGreaterThan(0)
      expect(after.hits).toEqual([])
      expect((yield* sessions.unlock("ses_scan", password)).title).toBe(title)
    }),
  )

  scenario("changes the password of a converted session while preserving metadata and messages", (dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      const oldPassword = "LEGACY_OLD_PASSWORD_MARKER"
      const newPassword = "LEGACY_NEW_PASSWORD_MARKER"
      yield* insertStandardLegacy(dir)
      yield* sessions.convert({ sessionID: "ses_conv1", password: oldPassword, kdf: KDF })
      const metadata = yield* sessions.unlock("ses_conv1", oldPassword)
      const messages = yield* sessions.messages("ses_conv1")
      yield* sessions.changePassword({ sessionID: "ses_conv1", oldPassword, newPassword, kdf: KDF })
      expect(yield* sessions.isUnlocked("ses_conv1")).toBe(true)
      expect(yield* sessions.messages("ses_conv1")).toEqual(messages)
      yield* sessions.lock("ses_conv1")
      const oldError = yield* sessions.unlock("ses_conv1", oldPassword).pipe(Effect.flip)
      expect(oldError).toBeInstanceOf(PrivateSession.InvalidPasswordError)
      expect(oldError._tag).toBe("PrivateSession.InvalidPasswordError")
      expect(yield* sessions.isUnlocked("ses_conv1")).toBe(false)
      expect(yield* sessions.unlock("ses_conv1", newPassword)).toEqual(metadata)
      expect(yield* sessions.messages("ses_conv1")).toEqual(messages)
    }),
  )

  scenario("lists multiple converted sessions by day DESC then id ASC and unlocks each independently", (dir) =>
    Effect.gen(function* () {
      const sessions = yield* PrivateSession.Service
      yield* insertRow(ProjectTable, projectRow("proj_multi", "/project/multi"))
      const specs = [
        { id: "ses_multi_a", title: "TITLE_MULTI_A", password: "PASSWORD_A", day: undefined as string | undefined },
        { id: "ses_multi_b", title: "TITLE_MULTI_B", password: "PASSWORD_B", day: "2030-01-02" },
        { id: "ses_multi_c", title: "TITLE_MULTI_C", password: "PASSWORD_C", day: "2030-01-02" },
      ]
      for (const spec of specs) {
        yield* insertRow(SessionTable, legacySessionRow({
          id: spec.id, project_id: "proj_multi", slug: spec.id, directory: `/project/${spec.id}`, title: spec.title,
        }))
        yield* insertRow(SessionMessageTable, messageRow("user", `msg_${spec.id}`, 1, { text: `TEXT_${spec.id}` }, 1000, spec.id))
      }
      for (const spec of specs) {
        yield* sessions.convert({
          sessionID: spec.id, password: spec.password, ...(spec.day ? { day: spec.day } : {}), kdf: KDF,
        })
      }
      expect(yield* sessions.list()).toEqual([
        { id: "ses_multi_b", day: "2030-01-02", unlocked: false },
        { id: "ses_multi_c", day: "2030-01-02", unlocked: false },
        { id: "ses_multi_a", day: "2025-06-15", unlocked: false },
      ])
      expect((yield* sessions.unlock("ses_multi_b", "PASSWORD_B")).title).toBe("TITLE_MULTI_B")
      expect((yield* sessions.unlock("ses_multi_a", "PASSWORD_A")).title).toBe("TITLE_MULTI_A")
      expect(yield* sessions.isUnlocked("ses_multi_b")).toBe(true)
      expect(yield* sessions.isUnlocked("ses_multi_a")).toBe(true)
      expect(yield* sessions.isUnlocked("ses_multi_c")).toBe(false)
      const crossError = yield* sessions.unlock("ses_multi_c", "PASSWORD_A").pipe(Effect.flip)
      expect(crossError).toBeInstanceOf(PrivateSession.InvalidPasswordError)
      expect(yield* sessions.isUnlocked("ses_multi_c")).toBe(false)
      yield* sessions.lock("ses_multi_a")
      expect(yield* sessions.isUnlocked("ses_multi_a")).toBe(false)
      expect(yield* sessions.isUnlocked("ses_multi_b")).toBe(true)
      expect((yield* sessions.unlock("ses_multi_c", "PASSWORD_C")).title).toBe("TITLE_MULTI_C")
    }),
  )
})
