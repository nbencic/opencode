import { expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import fs from "node:fs/promises"

const PRIVATE_ID = "ses_tui_private"
const PRIVATE_TITLE = "PRIVATE_TUI_TITLE_MARKER"
const PRIVATE_TEXT = "PRIVATE_TUI_TEXT_MARKER"
const PASSWORD = "secret-tui-password"

function errorBody(tag: string, sessionID: string, message: string) {
  return { _tag: tag, sessionID, message }
}

test("opens the private vault, masks passwords, unlocks, appends a message and locks again", async () => {
  await using state = await tmpdir()
  let unlocked = false
  const messages: Array<{ id: string; role: string; text: string; time: number }> = [
    { id: "msg_private_1", role: "user", text: PRIVATE_TEXT, time: 1000 },
  ]
  let lockedRequests = 0
  const fixture = await createAppFixture({
    state: state.path,
    fetch: async (url, request) => {
      if (!url.pathname.startsWith("/api/private-session")) return undefined
      if (url.pathname === "/api/private-session" && request.method === "GET") {
        return json({ data: [{ id: PRIVATE_ID, day: "2025-06-15", unlocked }] })
      }
      if (url.pathname === `/api/private-session/${PRIVATE_ID}/unlock` && request.method === "POST") {
        const body = (await request.json()) as { password?: string }
        const password = body.password
        if (password !== PASSWORD) {
          return json(errorBody("PrivateSessionInvalidPasswordError", PRIVATE_ID, "Incorrect password."), {
            status: 403,
          })
        }
        unlocked = true
        return json({ data: { title: PRIVATE_TITLE, directory: "/private/tui" } })
      }
      if (url.pathname === `/api/private-session/${PRIVATE_ID}/metadata` && request.method === "GET") {
        if (!unlocked) {
          return json(errorBody("PrivateSessionLockedError", PRIVATE_ID, "This private session is locked."), {
            status: 423,
          })
        }
        return json({ data: { title: PRIVATE_TITLE, directory: "/private/tui" } })
      }
      if (url.pathname === `/api/private-session/${PRIVATE_ID}/messages` && request.method === "GET") {
        if (!unlocked) {
          return json(errorBody("PrivateSessionLockedError", PRIVATE_ID, "This private session is locked."), {
            status: 423,
          })
        }
        return json({ data: messages })
      }
      if (url.pathname === `/api/private-session/${PRIVATE_ID}/messages` && request.method === "POST") {
        const body = (await request.json()) as { role: string; text: string }
        const message = { id: "msg_private_2", role: body.role, text: body.text, time: 2000 }
        messages.push(message)
        return json({ data: message })
      }
      if (url.pathname === `/api/private-session/${PRIVATE_ID}/blobs` && request.method === "GET") {
        return json({ data: [] })
      }
      if (url.pathname === `/api/private-session/${PRIVATE_ID}/lock` && request.method === "POST") {
        lockedRequests++
        unlocked = false
        return new Response(null, { status: 204 })
      }
      return undefined
    },
  })

  try {
    await fixture.ready
    await fixture.waitForFrame((frame) => frame.includes("commands"))
    await fixture.mockInput.typeText("/private")
    await fixture.waitForFrame((frame) => frame.includes("Open the encrypted private session vault"))
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes("Private sessions") && frame.includes(PRIVATE_ID))
    expect(fixture.captureCharFrame()).toContain("locked")
    expect(fixture.captureCharFrame()).not.toContain(PRIVATE_TITLE)

    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes("Unlock private session"))
    await fixture.mockInput.typeText("wrong-password")
    await fixture.waitForFrame((frame) => frame.includes("•"))
    expect(fixture.captureCharFrame()).not.toContain("wrong-password")
    expect(fixture.captureCharFrame()).toContain("•")
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes("Incorrect password."))
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes(PRIVATE_ID) && !frame.includes("Incorrect password."))

    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes("Unlock private session"))
    await fixture.mockInput.typeText(PASSWORD)
    await fixture.waitForFrame((frame) => frame.includes("•"))
    expect(fixture.captureCharFrame()).not.toContain(PASSWORD)
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame(
      (frame) => frame.includes("Private · unlocked") && frame.includes(PRIVATE_TITLE) && frame.includes(PRIVATE_TEXT),
    )
    expect(fixture.captureCharFrame()).toContain("/private/tui")

    await fixture.waitFor(() => fixture.renderer.currentFocusedEditor instanceof TextareaRenderable)
    await fixture.mockInput.typeText("PRIVATE_TUI_NEW_MESSAGE")
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes("PRIVATE_TUI_NEW_MESSAGE"))
    expect(messages.map((message) => message.text)).toEqual([PRIVATE_TEXT, "PRIVATE_TUI_NEW_MESSAGE"])

    await fixture.mockInput.typeText("/lock")
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes("Private sessions") && frame.includes("locked"))
    expect(lockedRequests).toBeGreaterThan(0)
    expect(fixture.captureCharFrame()).not.toContain(PRIVATE_TITLE)
    expect(fixture.captureCharFrame()).not.toContain("PRIVATE_TUI_NEW_MESSAGE")
  } finally {
    await fixture[Symbol.asyncDispose]()
  }

  expect(await hasMarker(state.path, PASSWORD)).toBe(false)
  expect(await hasMarker(state.path, "PRIVATE_TUI_NEW_MESSAGE")).toBe(false)
})

test("creates a private session with a recovery code without persisting private prompts", async () => {
  await using state = await tmpdir()
  let createdTitle = ""
  let createdPassword = ""
  let unlocked = false
  const recoveryCode = "RECOVERY_CODE_TUI_MARKER_abcdefghijklmnopqrstuv"
  const createdID = "ses_tui_created"
  const fixture = await createAppFixture({
    state: state.path,
    fetch: async (url, request) => {
      if (!url.pathname.startsWith("/api/private-session")) return undefined
      if (url.pathname === "/api/private-session" && request.method === "GET") {
        return json({
          data: createdTitle ? [{ id: createdID, day: "2025-06-16", unlocked }] : [],
        })
      }
      if (url.pathname === "/api/private-session" && request.method === "POST") {
        const body = (await request.json()) as { title: string; password: string }
        createdTitle = body.title
        createdPassword = body.password
        return json({ data: { id: createdID, day: "2025-06-16", unlocked: false } })
      }
      if (url.pathname === `/api/private-session/${createdID}/recovery` && request.method === "POST") {
        return json({ data: { code: recoveryCode } })
      }
      if (url.pathname === `/api/private-session/${createdID}/unlock` && request.method === "POST") {
        const body = (await request.json()) as { password?: string }
        if (body.password !== createdPassword) {
          return json(errorBody("PrivateSessionInvalidPasswordError", createdID, "Incorrect password."), {
            status: 403,
          })
        }
        unlocked = true
        return json({ data: { title: createdTitle, directory: "/private/created" } })
      }
      if (url.pathname === `/api/private-session/${createdID}/metadata` && request.method === "GET") {
        if (!unlocked) {
          return json(errorBody("PrivateSessionLockedError", createdID, "This private session is locked."), {
            status: 423,
          })
        }
        return json({ data: { title: createdTitle, directory: "/private/created" } })
      }
      if (url.pathname === `/api/private-session/${createdID}/messages` && request.method === "GET") {
        if (!unlocked) {
          return json(errorBody("PrivateSessionLockedError", createdID, "This private session is locked."), {
            status: 423,
          })
        }
        return json({ data: [] })
      }
      if (url.pathname === `/api/private-session/${createdID}/blobs` && request.method === "GET") {
        return json({ data: [] })
      }
      if (url.pathname === `/api/private-session/${createdID}/lock` && request.method === "POST") {
        unlocked = false
        return new Response(null, { status: 204 })
      }
      return undefined
    },
  })

  try {
    await fixture.ready
    await fixture.waitForFrame((frame) => frame.includes("commands"))
    await fixture.mockInput.typeText("/private")
    await fixture.waitForFrame((frame) => frame.includes("Open the encrypted private session vault"))
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes("No private sessions yet."))

    fixture.mockInput.pressKey("n")
    await fixture.waitForFrame((frame) => frame.includes("New private session"))
    await fixture.waitFor(() => fixture.renderer.currentFocusedEditor instanceof TextareaRenderable)
    await fixture.mockInput.typeText("CREATED_TITLE_MARKER")
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes("Choose a password"))
    await fixture.mockInput.typeText("new-password")
    expect(fixture.captureCharFrame()).not.toContain("new-password")
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes("Confirm password"))
    await fixture.mockInput.typeText("new-password")
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes("Create a recovery code?"))
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame((frame) => frame.includes("Recovery code") && frame.includes(recoveryCode))
    fixture.mockInput.pressEnter()
    await fixture.waitForFrame(
      (frame) => frame.includes("Private · unlocked") && frame.includes("CREATED_TITLE_MARKER"),
    )
  } finally {
    await fixture[Symbol.asyncDispose]()
  }

  expect(createdTitle).toBe("CREATED_TITLE_MARKER")
  expect(await hasMarker(state.path, "new-password")).toBe(false)
  expect(await hasMarker(state.path, "CREATED_TITLE_MARKER")).toBe(false)
})

async function hasMarker(directory: string, marker: string): Promise<boolean> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const full = `${directory}/${entry.name}`
    if (entry.isDirectory()) {
      if (await hasMarker(full, marker)) return true
    } else if (entry.isFile()) {
      const content = await fs.readFile(full)
      if (content.includes(Buffer.from(marker, "utf8"))) return true
    }
  }
  return false
}
