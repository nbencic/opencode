import { describe, expect } from "bun:test"
import path from "node:path"
import { sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environments } from "@opencode/core/environments"
import { EventTable } from "@opencode/core/event/sql"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { PrivateSession } from "@opencode/core/session/private"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionSearch } from "@opencode/core/session/search"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { SpaceTable } from "@opencode/core/space/sql"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { it } from "./lib/effect"
import { tmpdirScoped } from "./fixture/tmpdir"
import { promptLocationNode } from "./fixture/prompt-location"
import { globalProjectNode } from "./lib/project"

const app = (dir: string) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionInbox.node,
      Session.node,
      SessionTransfer.node,
      SessionSearch.node,
      PrivateSession.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Project.node.replace(globalProjectNode),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      Environments.node.replace(
        Layer.mock(Environments.Service, { availability: () => Effect.succeed({ _tag: "Cold" }) }),
      ),
      Global.node.replace(
        Global.layerWith({ data: path.join(dir, "data"), config: path.join(dir, "config") }),
      ),
      Database.node.replace(Database.configured({ path: path.join(dir, "data", "opencode.db") })),
    ],
  )

const kdf = { memory: 1024, passes: 1, parallelism: 1 }

const PRIVATE_ID = "ses_private_m3_isolation"
const PRIVATE_PASSWORD = "PRIVATE_M3_PASSWORD_MARKER"
const PRIVATE_TITLE = "PRIVATE_M3_TITLE_MARKER"
const PRIVATE_TEXT = "PRIVATE_M3_TEXT_MARKER"
const PRIVATE_MESSAGE_META = "PRIVATE_M3_MESSAGE_META_MARKER"
const PRIVATE_BLOB_NAME = "PRIVATE_M3_BLOB_NAME_MARKER"
const PRIVATE_BLOB_BODY = "PRIVATE_M3_BLOB_BODY_MARKER"
const PRIVATE_BLOB_META = "PRIVATE_M3_BLOB_META_MARKER"

const contentMarkers = [
  PRIVATE_TITLE,
  PRIVATE_TEXT,
  PRIVATE_MESSAGE_META,
  PRIVATE_BLOB_NAME,
  PRIVATE_BLOB_BODY,
  PRIVATE_BLOB_META,
  PRIVATE_PASSWORD,
]

const allMarkers = [PRIVATE_ID, ...contentMarkers]

const REGULAR_ID = "ses_m3_regular_coexist"
const REGULAR_TITLE = "REGULAR_M3_TITLE_MARKER"
const REGULAR_TEXT = "REGULAR_M3_TEXT_MARKER"

const LEGACY_ID = "ses_m3_legacy_converted"

const expectNoMarkers = (value: unknown, markers: string[] = contentMarkers) => {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  for (const marker of markers) expect(text).not.toContain(marker)
}

const findLeaks = (rows: unknown[], markers: string[]) =>
  rows.filter((row) => {
    const text = JSON.stringify(row)
    return markers.some((marker) => text.includes(marker))
  })

const seedPrivate = Effect.gen(function* () {
  const privateSessions = yield* PrivateSession.Service
  const summary = yield* privateSessions.create({
    id: PRIVATE_ID,
    password: PRIVATE_PASSWORD,
    title: PRIVATE_TITLE,
    directory: "/project",
    day: "2025-06-15",
    kdf,
  })
  yield* privateSessions.unlock(PRIVATE_ID, PRIVATE_PASSWORD)
  yield* privateSessions.appendMessage({
    sessionID: PRIVATE_ID,
    id: "msg_private_m3_1",
    role: "user",
    text: PRIVATE_TEXT,
    metadata: { marker: PRIVATE_MESSAGE_META },
    time: 1000,
  })
  yield* privateSessions.appendMessage({
    sessionID: PRIVATE_ID,
    id: "msg_private_m3_2",
    role: "assistant",
    text: `${PRIVATE_TEXT}_SECOND`,
    time: 2000,
  })
  yield* privateSessions.putBlob({
    sessionID: PRIVATE_ID,
    id: "blob_private_m3_1",
    data: new TextEncoder().encode(PRIVATE_BLOB_BODY),
    name: PRIVATE_BLOB_NAME,
    mime: "text/plain",
    metadata: { marker: PRIVATE_BLOB_META },
  })
  return summary
})

const seedLegacySession = (input: { id: string; title: string; text: string }) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: `proj_${input.id}`, worktree: "/project", sandboxes: [] } as never)
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: input.id,
        project_id: `proj_${input.id}`,
        slug: "m3",
        directory: "/project",
        title: input.title,
        version: "2.6.7",
        agent: "build",
        model: { providerID: "prov", id: "model" },
        time_created: Date.UTC(2025, 5, 15, 12, 0, 0),
        time_updated: Date.UTC(2025, 5, 15, 12, 0, 0),
      } as never)
      .run()
    yield* db
      .insert(SessionMessageTable)
      .values({
        id: `msg_${input.id}_user1`,
        session_id: input.id,
        type: "user",
        seq: 1,
        time_created: 1000,
        time_updated: 1000,
        data: { text: input.text, files: [], agents: [], skills: [], time: { created: 1000 } },
      } as never)
      .run()
  })

const indexAndDrain = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  yield* SessionSearchIndex.ensure(db)
  for (let i = 0; i < 256; i++) {
    const more = yield* SessionSearchIndex.buildChunk(db)
    if (!more) return
  }
})

describe("PrivateSession M3 isolation", () => {
  it.effect("Session.Service.get fails with Session.NotFoundError for a private session", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        const sessions = yield* Session.Service
        const error = yield* sessions.get(PRIVATE_ID as never).pipe(Effect.flip)
        expect(error._tag).toBe("Session.NotFoundError")
        expect((error as { sessionID?: string }).sessionID).toBe(PRIVATE_ID)
        expectNoMarkers(error)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("Session.Service.list never contains the private session", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        const sessions = yield* Session.Service
        const list = yield* sessions.list()
        expectNoMarkers(list, allMarkers)
        if (Array.isArray(list)) {
          expect(list.filter((item) => JSON.stringify(item).includes(PRIVATE_ID))).toEqual([])
        }
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("Session.Service.list({ search }) for the private title returns no data", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        const sessions = yield* Session.Service
        const result = yield* sessions.list({ search: PRIVATE_TITLE })
        expectNoMarkers(result, allMarkers)
        const items = Array.isArray(result) ? result : ((result as { items?: unknown[] }).items ?? [])
        expect(items).toEqual([])
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("SessionTransfer.Service.export fails Session.NotFoundError and leaks no markers", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        const transfer = yield* SessionTransfer.Service
        const error = yield* transfer.export({ sessionID: PRIVATE_ID as never }).pipe(Effect.flip)
        expect(error._tag).toBe("Session.NotFoundError")
        expect((error as { sessionID?: string }).sessionID).toBe(PRIVATE_ID)
        expectNoMarkers(error)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("search index build never indexes private title, message text or blob name markers", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        yield* indexAndDrain
        const search = yield* SessionSearch.Service
        for (const marker of contentMarkers) {
          expect(yield* search.search({ query: marker })).toEqual({ items: [] })
        }
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("SessionSearch.Service.search() never contains the private session", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        yield* indexAndDrain
        const search = yield* SessionSearch.Service
        const result = yield* search.search()
        expectNoMarkers(result, allMarkers)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("SessionSearch.Service.read fails SessionSearch.SessionNotFoundError for a private session", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        yield* indexAndDrain
        const search = yield* SessionSearch.Service
        const error = yield* search.read({ sessionID: PRIVATE_ID as never }).pipe(Effect.flip)
        expect(error._tag).toBe("SessionSearch.SessionNotFoundError")
        expect((error as { sessionID?: string }).sessionID).toBe(PRIVATE_ID)
        expectNoMarkers(error)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("session_search_document has no row for the private session or its markers", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        yield* indexAndDrain
        const db = (yield* Database.Service).db
        const forSession = yield* db.all(
          sql`SELECT session_id FROM session_search_document WHERE session_id = ${PRIVATE_ID}`,
        )
        expect(forSession).toEqual([])
        const rows = yield* db.all(sql`SELECT * FROM session_search_document`)
        expect(findLeaks(rows, allMarkers)).toEqual([])
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("space table has no row containing the private session or its markers", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        const db = (yield* Database.Service).db
        const rows = yield* db.select().from(SpaceTable).all()
        expect(findLeaks(rows, allMarkers)).toEqual([])
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("event table has no row for the private session aggregate", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        const db = (yield* Database.Service).db
        const rows = yield* db.select().from(EventTable).all()
        expect(rows.filter((row) => (row as { aggregate_id?: string }).aggregate_id === PRIVATE_ID)).toEqual([])
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("event data contains no private markers", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        const db = (yield* Database.Service).db
        const rows = yield* db.select().from(EventTable).all()
        expect(findLeaks(rows, contentMarkers)).toEqual([])
        const payloadLeaks = rows.filter((row) => {
          const text = JSON.stringify((row as { data?: unknown }).data)
          return contentMarkers.some((marker) => text.includes(marker))
        })
        expect(payloadLeaks).toEqual([])
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("session, session_message and session_part have no row for the private session", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        const db = (yield* Database.Service).db
        const sessionRows = yield* db.select().from(SessionTable).all()
        expect(sessionRows.filter((row) => (row as { id?: string }).id === PRIVATE_ID)).toEqual([])
        expect(findLeaks(sessionRows, allMarkers)).toEqual([])

        const messageRows = yield* db.select().from(SessionMessageTable).all()
        expect(
          messageRows.filter((row) => (row as { session_id?: string }).session_id === PRIVATE_ID),
        ).toEqual([])
        expect(findLeaks(messageRows, allMarkers)).toEqual([])

        const partRows = yield* db.select().from(SessionPartTable).all()
        expect(findLeaks(partRows, allMarkers)).toEqual([])
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("coexistence: searching a regular session finds only the regular session", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        yield* seedLegacySession({ id: REGULAR_ID, title: REGULAR_TITLE, text: REGULAR_TEXT })
        yield* indexAndDrain
        const search = yield* SessionSearch.Service

        const titleResult = yield* search.search({ query: REGULAR_TITLE })
        expect((titleResult as { items?: unknown[] }).items?.length ?? 0).toBeGreaterThan(0)
        expect(JSON.stringify(titleResult)).toContain(REGULAR_ID)
        expectNoMarkers(titleResult, allMarkers)

        const textResult = yield* search.search({ query: REGULAR_TEXT })
        expect((textResult as { items?: unknown[] }).items?.length ?? 0).toBeGreaterThan(0)
        expect(JSON.stringify(textResult)).toContain(REGULAR_ID)
        expectNoMarkers(textResult, allMarkers)

        for (const marker of [PRIVATE_TITLE, PRIVATE_TEXT, PRIVATE_BLOB_NAME]) {
          expect(yield* search.search({ query: marker })).toEqual({ items: [] })
        }
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("coexistence: regular list and export contain no private markers", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedPrivate
        yield* seedLegacySession({ id: REGULAR_ID, title: REGULAR_TITLE, text: REGULAR_TEXT })
        const sessions = yield* Session.Service
        const transfer = yield* SessionTransfer.Service

        const list = yield* sessions.list()
        expect(JSON.stringify(list)).toContain(REGULAR_ID)
        expectNoMarkers(list, allMarkers)

        const regular = yield* sessions.get(REGULAR_ID as never)
        expect(regular).toBeDefined()
        expectNoMarkers(regular, allMarkers)

        const bundle = yield* transfer.export({ sessionID: REGULAR_ID as never })
        expect(JSON.stringify(bundle)).toContain(REGULAR_ID)
        expectNoMarkers(bundle, allMarkers)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("converted legacy session is absent from list, get and transfer export", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedLegacySession({ id: LEGACY_ID, title: PRIVATE_TITLE, text: PRIVATE_TEXT })
        const privateSessions = yield* PrivateSession.Service
        const summary = yield* privateSessions.convert({
          sessionID: LEGACY_ID,
          password: PRIVATE_PASSWORD,
          kdf,
        })
        expect(summary).toEqual({ id: LEGACY_ID, day: "2025-06-15", unlocked: false })

        const metadata = yield* privateSessions.unlock(LEGACY_ID, PRIVATE_PASSWORD)
        expect(metadata.title).toBe(PRIVATE_TITLE)
        expect(metadata.directory).toBe("/project")
        const messages = yield* privateSessions.messages(LEGACY_ID)
        expect(messages.length).toBe(1)
        expect(messages[0].text).toBe(PRIVATE_TEXT)

        const sessions = yield* Session.Service
        const getError = yield* sessions.get(LEGACY_ID as never).pipe(Effect.flip)
        expect(getError._tag).toBe("Session.NotFoundError")
        expect((getError as { sessionID?: string }).sessionID).toBe(LEGACY_ID)

        const list = yield* sessions.list()
        expect(JSON.stringify(list)).not.toContain(LEGACY_ID)
        expectNoMarkers(list, allMarkers)

        const transfer = yield* SessionTransfer.Service
        const exportError = yield* transfer.export({ sessionID: LEGACY_ID as never }).pipe(Effect.flip)
        expect(exportError._tag).toBe("Session.NotFoundError")
        expect((exportError as { sessionID?: string }).sessionID).toBe(LEGACY_ID)
        expectNoMarkers(exportError)
      }).pipe(Effect.provide(app(dir)))
    }),
  )

  it.effect("converted legacy session is absent from search and regular session tables", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-private-m3-")).path
      yield* Effect.gen(function* () {
        yield* seedLegacySession({ id: LEGACY_ID, title: PRIVATE_TITLE, text: PRIVATE_TEXT })
        const privateSessions = yield* PrivateSession.Service
        yield* privateSessions.convert({
          sessionID: LEGACY_ID,
          password: PRIVATE_PASSWORD,
          kdf,
        })
        yield* indexAndDrain

        const search = yield* SessionSearch.Service
        for (const marker of [PRIVATE_TITLE, PRIVATE_TEXT]) {
          expect(yield* search.search({ query: marker })).toEqual({ items: [] })
        }
        const allResults = yield* search.search()
        expect(JSON.stringify(allResults)).not.toContain(LEGACY_ID)
        expectNoMarkers(allResults, allMarkers)

        const readError = yield* search.read({ sessionID: LEGACY_ID as never }).pipe(Effect.flip)
        expect(readError._tag).toBe("SessionSearch.SessionNotFoundError")
        expect((readError as { sessionID?: string }).sessionID).toBe(LEGACY_ID)

        const db = (yield* Database.Service).db
        const documentRows = yield* db.all(
          sql`SELECT * FROM session_search_document WHERE session_id = ${LEGACY_ID}`,
        )
        expect(documentRows).toEqual([])
        const allDocuments = yield* db.all(sql`SELECT * FROM session_search_document`)
        expect(findLeaks(allDocuments, allMarkers)).toEqual([])

        const sessionRows = yield* db.select().from(SessionTable).all()
        expect(sessionRows.filter((row) => (row as { id?: string }).id === LEGACY_ID)).toEqual([])
        expect(findLeaks(sessionRows, allMarkers)).toEqual([])

        const messageRows = yield* db.select().from(SessionMessageTable).all()
        expect(
          messageRows.filter((row) => (row as { session_id?: string }).session_id === LEGACY_ID),
        ).toEqual([])
        expect(findLeaks(messageRows, allMarkers)).toEqual([])

        const partRows = yield* db.select().from(SessionPartTable).all()
        expect(findLeaks(partRows, allMarkers)).toEqual([])
      }).pipe(Effect.provide(app(dir)))
    }),
  )
})
