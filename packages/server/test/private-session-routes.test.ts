import { expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { OpenCode } from "@opencode/client"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const kdf = { memory: 1024, passes: 1, parallelism: 1 }

const client = (handler: (request: Request) => Promise<Response>) =>
  OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })

it.live("private session routes support create, lock, blobs, export, recovery and rotation", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-private-api-")).path
    const server = yield* serveRoutes({
      app: { version: "test" },
      database: { path: path.join(dir, "opencode.db") },
      config: { directory: dir },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const api = client(server.handler)
    const sessionID = "ses_api_private"

    expect(yield* Effect.promise(() => api.privateSession.list())).toEqual([])

    const created = yield* Effect.promise(() =>
      api.privateSession.create({
        id: sessionID,
        day: "2025-06-15",
        password: "api-password",
        title: "API_TITLE_MARKER",
        directory: "/project",
        kdf,
      }),
    )
    expect(created).toEqual({ id: sessionID, day: "2025-06-15", unlocked: false })
    expect(yield* Effect.promise(() => api.privateSession.list())).toEqual([created])
    expect(yield* Effect.promise(() => api.privateSession.get({ sessionID }))).toEqual(created)

    const locked = yield* Effect.promise(() =>
      api.privateSession.messages({ sessionID }).then(
        () => undefined,
        (error: unknown) => error,
      ),
    )
    expect(locked).toMatchObject({ _tag: "PrivateSessionLockedError", sessionID })

    const wrong = yield* Effect.promise(() =>
      api.privateSession.unlock({ sessionID, password: "wrong" }).then(
        () => undefined,
        (error: unknown) => error,
      ),
    )
    expect(wrong).toMatchObject({ _tag: "PrivateSessionInvalidPasswordError", sessionID })

    const metadata = yield* Effect.promise(() =>
      api.privateSession.unlock({ sessionID, password: "api-password", autoLockMs: 60_000 }),
    )
    expect(metadata).toEqual({ title: "API_TITLE_MARKER", directory: "/project" })
    expect(yield* Effect.promise(() => api.privateSession.metadata({ sessionID }))).toEqual(metadata)

    const first = yield* Effect.promise(() =>
      api.privateSession.appendMessage({ sessionID, role: "user", text: "API_MESSAGE_ONE" }),
    )
    const second = yield* Effect.promise(() =>
      api.privateSession.appendMessage({ sessionID, role: "assistant", text: "API_MESSAGE_TWO", metadata: { n: 2 } }),
    )
    expect((yield* Effect.promise(() => api.privateSession.messages({ sessionID }))).map((item) => item.id)).toEqual([
      first.id,
      second.id,
    ])

    const blobBytes = Uint8Array.from({ length: 256 }, (_, index) => index)
    const blob = yield* Effect.promise(() =>
      api.privateSession.putBlob({
        sessionID,
        id: "api_blob",
        data: Buffer.from(blobBytes).toString("base64"),
        name: "api.bin",
        mime: "application/octet-stream",
        metadata: { kind: "test" },
      }),
    )
    expect(blob).toMatchObject({ id: "api_blob", sessionID, seq: 1, size: 256, name: "api.bin" })
    expect(yield* Effect.promise(() => api.privateSession.listBlobs({ sessionID }))).toEqual([blob])
    const got = yield* Effect.promise(() => api.privateSession.getBlob({ sessionID, blobID: "api_blob" }))
    expect(got.info).toEqual(blob)
    expect(Buffer.from(got.data, "base64")).toEqual(Buffer.from(blobBytes))

    yield* Effect.promise(() => api.privateSession.lock({ sessionID }))
    const exported = yield* Effect.promise(() => api.privateSession.export({ sessionID }))
    expect(exported.format).toBe("opencode-private-session")
    expect(exported.messages).toHaveLength(2)
    expect(exported.blobs).toHaveLength(1)
    expect(JSON.stringify(exported)).not.toContain("API_TITLE_MARKER")
    expect(JSON.stringify(exported)).not.toContain("API_MESSAGE_ONE")
    expect(JSON.stringify(exported)).not.toContain("api.bin")

    const recovery = yield* Effect.promise(() =>
      api.privateSession.createRecovery({ sessionID, password: "api-password", kdf }),
    )
    expect(recovery.code).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const rotated = yield* Effect.promise(() =>
      api.privateSession.rotate({
        sessionID,
        password: "api-password",
        newPassword: "rotated-password",
        recoveryCode: recovery.code,
        kdf,
      }),
    )
    expect(rotated).toEqual({ id: sessionID, day: "2025-06-15", unlocked: false })
    const rotatedLocked = yield* Effect.promise(() =>
      api.privateSession.metadata({ sessionID }).then(
        () => undefined,
        (error: unknown) => error,
      ),
    )
    expect(rotatedLocked).toMatchObject({ _tag: "PrivateSessionLockedError", sessionID })

    const unlocked = yield* Effect.promise(() =>
      api.privateSession.unlock({ sessionID, password: "rotated-password", autoLockMs: 60_000 }),
    )
    expect(unlocked).toEqual(metadata)
    expect(yield* Effect.promise(() => api.privateSession.messages({ sessionID }))).toHaveLength(2)
    const rotatedBlob = yield* Effect.promise(() =>
      api.privateSession
        .getBlob({ sessionID, blobID: "api_blob" })
        .then((result) => Buffer.from(result.data, "base64")),
    )
    expect(rotatedBlob).toEqual(Buffer.from(blobBytes))

    yield* Effect.promise(() => api.privateSession.lockAll())
    expect(yield* Effect.promise(() => api.privateSession.get({ sessionID }))).toEqual({
      id: sessionID,
      day: "2025-06-15",
      unlocked: false,
    })

    yield* Effect.promise(() => api.privateSession.remove({ sessionID }))
    expect(yield* Effect.promise(() => api.privateSession.list())).toEqual([])
  }),
)
