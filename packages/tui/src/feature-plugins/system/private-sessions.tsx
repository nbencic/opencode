import { Plugin } from "@opencode/plugin/tui"
import type {
  PrivateSessionBlobInfo,
  PrivateSessionExportBundle,
  PrivateSessionMessageContent,
  PrivateSessionMetadata,
  PrivateSessionSummary,
} from "@opencode/client"
import { TextAttributes, type ScrollBoxRenderable, type TextareaRenderable } from "@opentui/core"
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { useTheme } from "../../context/theme"
import type { Route } from "../../context/route"
import { errorMessage } from "../../util/error"
import { DialogSecret } from "../../ui/dialog-secret"
import { DialogRecoveryCode } from "../../ui/dialog-recovery-code"
import { DialogBlobPreview } from "../../ui/dialog-blob-preview"

const ROUTE_VAULT = "vault"
const ROUTE_SESSION = "private-session"
const AUTO_LOCK_MINUTES = 5
const AUTO_LOCK_MS = AUTO_LOCK_MINUTES * 60 * 1000
const PRIVATE_HELP = [
  "/help",
  "/lock                 lock this session and return to the vault",
  "/attach <path>       encrypt and attach a local file",
  "/blobs                list and preview encrypted attachments",
  "/remove-blob <id>    delete one encrypted attachment",
  "/export [path]       save an encrypted export bundle",
  "/password             change the password",
  "/recovery             create or replace a recovery code",
  "/rotate               re-encrypt everything under a new key and lock",
].join("\n")

function errorTag(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return
  const tag = (error as { readonly _tag?: unknown })._tag
  return typeof tag === "string" ? tag : undefined
}

export function privateErrorMessage(error: unknown): string {
  switch (errorTag(error)) {
    case "PrivateSessionInvalidPasswordError":
      return "Incorrect password."
    case "PrivateSessionLockedError":
      return "This private session is locked. Unlock it first."
    case "PrivateSessionNotFoundError":
      return "Private session not found."
    case "PrivateSessionCorruptError":
      return "Private session data is damaged and could not be decrypted."
    case "PrivateSessionInvalidRecoveryCodeError":
      return "Recovery code is invalid or has already been used."
    case "PrivateSessionBlobNotFoundError":
      return "Private blob not found."
    case "InvalidRequestError":
    case "ConflictError":
      return errorMessage(error)
    default:
      return errorMessage(error)
  }
}

function isLockedError(error: unknown) {
  return errorTag(error) === "PrivateSessionLockedError"
}

function shortID(id: string) {
  return id.length > 24 ? `${id.slice(0, 23)}…` : id
}

function formatTime(time: number) {
  return new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

function formatRemaining(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

function mimeFor(file: string) {
  switch (path.extname(file).toLowerCase()) {
    case ".txt":
    case ".log":
    case ".md":
    case ".csv":
      return "text/plain"
    case ".json":
      return "application/json"
    case ".xml":
      return "application/xml"
    case ".html":
    case ".htm":
      return "text/html"
    case ".png":
      return "image/png"
    case ".jpg":
    case ".jpeg":
      return "image/jpeg"
    case ".gif":
      return "image/gif"
    case ".pdf":
      return "application/pdf"
    default:
      return "application/octet-stream"
  }
}

function askSecret(
  context: Plugin.Context,
  options: { title: string; description?: string; placeholder?: string; allowEmpty?: boolean },
): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    let settled = false
    const done = (value: string | undefined) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    context.ui.dialog.show(
      () => (
        <DialogSecret
          {...options}
          onConfirm={(value) => {
            done(value)
            context.ui.dialog.clear()
          }}
          onCancel={() => {
            done(undefined)
            context.ui.dialog.clear()
          }}
        />
      ),
      () => done(undefined),
    )
  })
}

function askText(
  context: Plugin.Context,
  options: { title: string; description?: string; placeholder?: string; value?: string },
): Promise<string | undefined> {
  return context.ui.dialog.prompt(options)
}

function alertError(context: Plugin.Context, title: string, error: unknown) {
  return context.ui.dialog.alert({ title, message: privateErrorMessage(error) })
}

function showRecoveryCode(context: Plugin.Context, code: string): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      resolve()
    }
    context.ui.dialog.show(() => <DialogRecoveryCode code={code} onClose={done} />, done)
  })
}

function showBlobPreview(context: Plugin.Context, props: { title: string; info: string; text: string }): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      resolve()
    }
    context.ui.dialog.show(() => <DialogBlobPreview {...props} onClose={done} />, done)
  })
}

function askConfirmedSecret(
  context: Plugin.Context,
  options: {
    title: string
    description?: string
    confirmTitle: string
    confirmDescription?: string
    allowEmpty?: boolean
  },
): Promise<string | undefined> {
  return (async () => {
    const first = await askSecret(context, {
      title: options.title,
      description: options.description,
      allowEmpty: options.allowEmpty,
    })
    if (first === undefined) return
    if (options.allowEmpty && first.length === 0) return first
    const second = await askSecret(context, {
      title: options.confirmTitle,
      description: options.confirmDescription,
    })
    if (second === undefined) return
    if (first !== second) {
      await context.ui.dialog.alert({ title: "Passwords do not match", message: "Please try again." })
      return
    }
    return first
  })()
}

function VaultPage(props: {
  context: Plugin.Context
  initialSessionID?: string
  onBack: () => void
  previousSessionID?: string
}) {
  const context = props.context
  const theme = useTheme()
  const [sessions, setSessions] = createSignal<PrivateSessionSummary[]>([])
  const [selected, setSelected] = createSignal(0)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)

  const selectedSession = () => sessions()[selected()]

  const refresh = async () => {
    setLoading(true)
    try {
      const list = await context.client.privateSession.list()
      setSessions(list)
      setError(undefined)
      setSelected((current) => Math.min(current, Math.max(0, list.length - 1)))
    } catch (cause) {
      setError(privateErrorMessage(cause))
    } finally {
      setLoading(false)
    }
  }

  const withBusy = async (operation: () => Promise<void>) => {
    if (busy()) return
    setBusy(true)
    try {
      await operation()
    } finally {
      setBusy(false)
      await refresh()
    }
  }

  const move = (delta: number) => {
    if (sessions().length === 0) return
    setSelected((current) => Math.max(0, Math.min(sessions().length - 1, current + delta)))
  }

  const openSession = (summary: PrivateSessionSummary) =>
    withBusy(async () => {
      if (!summary.unlocked) {
        const password = await askSecret(context, {
          title: "Unlock private session",
          description: `Enter the password for ${summary.id}. This session will auto-lock after ${AUTO_LOCK_MINUTES} minutes of inactivity.`,
          placeholder: "Password",
        })
        if (password === undefined) return
        await context.client.privateSession.unlock({
          sessionID: summary.id,
          password,
          autoLockMs: AUTO_LOCK_MS,
        })
      }
      context.ui.router.navigate({
        type: "plugin",
        name: ROUTE_SESSION,
        data: { sessionID: summary.id, day: summary.day },
      })
    }).catch((cause) => alertError(context, "Could not unlock private session", cause))

  const openSelected = () => {
    const summary = selectedSession()
    if (summary) return openSession(summary)
  }

  const create = () =>
    withBusy(async () => {
      const title = await askText(context, {
        title: "New private session",
        description: "The title and every message will be stored encrypted.",
        placeholder: "Title",
      })
      if (title === undefined || title.trim().length === 0) return
      const password = await askConfirmedSecret(context, {
        title: "Choose a password",
        description: "The password is never stored. You need it, or a recovery code, to unlock this session.",
        confirmTitle: "Confirm password",
        confirmDescription: "Type the same password again.",
      })
      if (!password) return
      const created = await context.client.privateSession.create({
        title: title.trim(),
        directory: process.cwd(),
        password,
      })
      const wantsRecovery = await context.ui.dialog.confirm({
        title: "Create a recovery code?",
        message: "A recovery code can reset a forgotten password. It will be shown exactly once.",
        label: { confirm: "create code", cancel: "skip" },
      })
      if (wantsRecovery) {
        const generated = await context.client.privateSession.createRecovery({
          sessionID: created.id,
          password,
        })
        await showRecoveryCode(context, generated.code)
      }
      await context.client.privateSession.unlock({
        sessionID: created.id,
        password,
        autoLockMs: AUTO_LOCK_MS,
      })
      context.ui.router.navigate({
        type: "plugin",
        name: ROUTE_SESSION,
        data: { sessionID: created.id, day: created.day },
      })
    }).catch((cause) => alertError(context, "Could not create private session", cause))

  const importBundle = () =>
    withBusy(async () => {
      const file = await askText(context, {
        title: "Import private session",
        description: "Enter the path of an encrypted .opencode-private.json bundle.",
        placeholder: "Bundle path",
      })
      if (file === undefined || file.trim().length === 0) return
      const parsed: unknown = JSON.parse(await readFile(file.trim(), "utf8"))
      if (typeof parsed !== "object" || parsed === null) throw new Error("The bundle file must contain a JSON object.")
      const imported = await context.client.privateSession.import({
        bundle: parsed as PrivateSessionExportBundle,
      })
      await context.ui.dialog.alert({
        title: "Private session imported",
        message: `Imported ${imported.id} (${imported.day}). It is locked; open it to enter the password.`,
      })
    }).catch((cause) => alertError(context, "Could not import private session", cause))

  const exportSelected = () =>
    withBusy(async () => {
      const summary = selectedSession()
      if (!summary) return
      const output = await askText(context, {
        title: "Export private session",
        description: "Only ciphertext is written. Encryption does not depend on the file being secret at rest.",
        placeholder: "Output path",
        value: path.join(process.cwd(), `${summary.id}.opencode-private.json`),
      })
      if (output === undefined || output.trim().length === 0) return
      const bundle = await context.client.privateSession.export({ sessionID: summary.id })
      await writeFile(output.trim(), JSON.stringify(bundle, null, 2), { mode: 0o600 })
      await context.ui.dialog.alert({
        title: "Encrypted export saved",
        message: `Saved ciphertext to ${output.trim()}. Keep the password safe; it is required to import.`,
      })
    }).catch((cause) => alertError(context, "Could not export private session", cause))

  const recoverSelected = () =>
    withBusy(async () => {
      const summary = selectedSession()
      if (!summary) return
      const code = await askSecret(context, {
        title: "Recover private session",
        description: `Enter the recovery code for ${summary.id}.`,
        placeholder: "Recovery code",
      })
      if (code === undefined) return
      const newPassword = await askConfirmedSecret(context, {
        title: "New password",
        description: "The recovery code will be used up when the password is replaced.",
        confirmTitle: "Confirm new password",
      })
      if (!newPassword) return
      await context.client.privateSession.recover({
        sessionID: summary.id,
        recoveryCode: code,
        newPassword,
      })
      await context.ui.dialog.alert({
        title: "Password replaced",
        message: "Unlock the session with the new password. The recovery code is no longer valid.",
      })
    }).catch((cause) => alertError(context, "Could not recover private session", cause))

  const convert = () =>
    withBusy(async () => {
      const sessionID = await askText(context, {
        title: "Convert session to private",
        description:
          "Moves one regular session into encrypted storage and deletes its plaintext legacy rows. This cannot be undone.",
        placeholder: "Session ID",
        value: props.previousSessionID ?? "",
      })
      if (sessionID === undefined || sessionID.trim().length === 0) return
      const id = sessionID.trim()
      const confirmed = await context.ui.dialog.confirm({
        title: "Convert this session?",
        message: `${id} will disappear from regular history and its plaintext rows will be deleted.`,
        label: { confirm: "convert", cancel: "cancel" },
      })
      if (!confirmed) return
      const password = await askConfirmedSecret(context, {
        title: "Choose a password",
        description: "The password is never stored. It protects the converted session.",
        confirmTitle: "Confirm password",
      })
      if (!password) return
      const converted = await context.client.privateSession.convert({ sessionID: id, password })
      context.ui.tabs.close(id)
      await context.ui.dialog.alert({
        title: "Session converted",
        message: `${converted.id} is now a locked private session. Unlock it from the vault.`,
      })
    }).catch((cause) => alertError(context, "Could not convert session", cause))

  const removeSelected = () =>
    withBusy(async () => {
      const summary = selectedSession()
      if (!summary) return
      const confirmed = await context.ui.dialog.confirm({
        title: "Delete private session?",
        message: `${summary.id} (${summary.day}) and all of its encrypted messages and attachments will be permanently deleted.`,
        label: { confirm: "delete", cancel: "cancel" },
      })
      if (!confirmed) return
      await context.client.privateSession.remove({ sessionID: summary.id })
    }).catch((cause) => alertError(context, "Could not delete private session", cause))

  const lockAll = () =>
    withBusy(async () => {
      await context.client.privateSession.lockAll()
      context.ui.toast.show({ message: "All private sessions locked", variant: "success" })
    }).catch((cause) => alertError(context, "Could not lock private sessions", cause))

  onMount(() => {
    void refresh().then(() => {
      const wanted = props.initialSessionID
      if (!wanted) return
      const index = sessions().findIndex((session) => session.id === wanted)
      if (index >= 0) setSelected(index)
    })
  })

  context.keymap.layer(() => ({
    enabled: () => !busy(),
    commands: [
      { bind: "up", title: "Previous private session", group: "Private", run: () => move(-1) },
      { bind: "k", title: "Previous private session", group: "Private", run: () => move(-1) },
      { bind: "down", title: "Next private session", group: "Private", run: () => move(1) },
      { bind: "j", title: "Next private session", group: "Private", run: () => move(1) },
      { bind: "return", title: "Open private session", group: "Private", run: () => void openSelected() },
      { bind: "n", title: "New private session", group: "Private", run: () => void create() },
      { bind: "i", title: "Import private session", group: "Private", run: () => void importBundle() },
      { bind: "x", title: "Export private session", group: "Private", run: () => void exportSelected() },
      { bind: "r", title: "Recover private session", group: "Private", run: () => void recoverSelected() },
      { bind: "c", title: "Convert session to private", group: "Private", run: () => void convert() },
      { bind: "d", title: "Delete private session", group: "Private", run: () => void removeSelected() },
      { bind: "l", title: "Lock all private sessions", group: "Private", run: () => void lockAll() },
      { bind: "escape", title: "Back", group: "Private", run: () => props.onBack() },
    ],
  }))

  return (
    <box flexGrow={1} minHeight={0} flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
          Private sessions
        </text>
        <text fg={theme.text.muted}>
          {loading() ? "Loading…" : `${sessions().length} ${sessions().length === 1 ? "session" : "sessions"}`}
        </text>
      </box>
      <Show when={error()}>
        {(message) => (
          <text fg={theme.text.feedback.error.base} wrapMode="word">
            {message()}
          </text>
        )}
      </Show>
      <Show when={!loading() && !error()}>
        <Show
          when={sessions().length > 0}
          fallback={
            <box flexGrow={1} minHeight={0} alignItems="center" justifyContent="center" gap={1}>
              <text fg={theme.text.muted}>No private sessions yet.</text>
              <text fg={theme.text.muted}>Press n to create one, or c to convert a regular session.</text>
            </box>
          }
        >
          <scrollbox flexGrow={1} minHeight={0} contentOptions={{ minHeight: 0 }}>
            <For each={sessions()}>
              {(summary, index) => {
                const active = () => selected() === index()
                return (
                  <box
                    paddingLeft={1}
                    paddingRight={1}
                    flexDirection="row"
                    justifyContent="space-between"
                    backgroundColor={active() ? theme.background.action.primary.focused : undefined}
                    onMouseUp={() => {
                      setSelected(index())
                      void openSession(summary)
                    }}
                  >
                    <text
                      fg={active() ? theme.text.action.primary.focused : theme.text.base}
                      attributes={active() ? TextAttributes.BOLD : undefined}
                      selectable={false}
                    >
                      {summary.unlocked ? "unlocked" : "locked  "} {summary.id}
                    </text>
                    <text fg={active() ? theme.text.action.primary.focused : theme.text.muted}>{summary.day}</text>
                  </box>
                )
              }}
            </For>
          </scrollbox>
        </Show>
      </Show>
      <box flexDirection="column" flexShrink={0} gap={0}>
        <text fg={theme.text.muted} wrapMode="word">
          enter open · n new · i import · x export · r recover · c convert · d delete · l lock all · esc back
        </text>
        <text fg={theme.text.muted} wrapMode="word">
          Locked sessions show only id and day. {AUTO_LOCK_MINUTES}-minute idle auto-lock is applied on unlock.
        </text>
      </box>
    </box>
  )
}

function PrivateSessionPage(props: { context: Plugin.Context; sessionID: string; day?: string }) {
  const context = props.context
  const theme = useTheme()
  const sessionID = props.sessionID
  const [metadata, setMetadata] = createSignal<PrivateSessionMetadata>()
  const [messages, setMessages] = createSignal<PrivateSessionMessageContent[]>([])
  const [blobs, setBlobs] = createSignal<PrivateSessionBlobInfo[]>([])
  const [locked, setLocked] = createSignal(true)
  const [loading, setLoading] = createSignal(true)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [deadline, setDeadline] = createSignal<number>()
  const [now, setNow] = createSignal(Date.now())
  let textarea: TextareaRenderable | undefined
  let scroll: ScrollBoxRenderable | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let lockRequested = false

  const remaining = () => {
    const deadlineMs = deadline()
    return deadlineMs === undefined ? undefined : Math.max(0, deadlineMs - now())
  }

  const touch = () => {
    const current = Date.now()
    setNow(current)
    setDeadline(current + AUTO_LOCK_MS)
  }

  const clearDecrypted = () => {
    setMetadata(undefined)
    setMessages([])
    setBlobs([])
    setDeadline(undefined)
    if (textarea && !textarea.isDestroyed) textarea.setText("")
  }

  const lockLocally = () => {
    clearDecrypted()
    setLocked(true)
  }

  const lockAndLeave = async () => {
    if (lockRequested) return
    lockRequested = true
    try {
      await context.client.privateSession.lock({ sessionID })
    } catch {}
    lockLocally()
    context.ui.router.navigate({ type: "plugin", name: ROUTE_VAULT })
  }

  const load = async () => {
    setLoading(true)
    try {
      const meta = await context.client.privateSession.metadata({ sessionID })
      const items = await context.client.privateSession.messages({ sessionID })
      const attachments = await context.client.privateSession.listBlobs({ sessionID })
      setMetadata(meta)
      setMessages(items)
      setBlobs(attachments)
      setLocked(false)
      setError(undefined)
      touch()
      setTimeout(() => {
        if (textarea && !textarea.isDestroyed && !locked()) textarea.focus()
      }, 5)
    } catch (cause) {
      clearDecrypted()
      setLocked(true)
      setError(isLockedError(cause) ? undefined : privateErrorMessage(cause))
    } finally {
      setLoading(false)
    }
  }

  const unlock = async () => {
    if (busy()) return
    setBusy(true)
    try {
      const password = await askSecret(context, {
        title: "Unlock private session",
        description: `Enter the password for ${shortID(sessionID)}. Auto-locks after ${AUTO_LOCK_MINUTES} minutes of inactivity.`,
        placeholder: "Password",
      })
      if (password === undefined) return
      await context.client.privateSession.unlock({ sessionID, password, autoLockMs: AUTO_LOCK_MS })
      await load()
    } catch (cause) {
      await alertError(context, "Could not unlock private session", cause)
    } finally {
      setBusy(false)
    }
  }

  const refreshMessages = async () => {
    const items = await context.client.privateSession.messages({ sessionID })
    setMessages(items)
    touch()
    queueMicrotask(() => {
      if (scroll) scroll.scrollTo(scroll.scrollHeight)
    })
  }

  const refreshBlobs = async () => {
    setBlobs(await context.client.privateSession.listBlobs({ sessionID }))
    touch()
  }

  const failChat = (cause: unknown) => {
    if (isLockedError(cause)) {
      lockLocally()
      return
    }
    context.ui.toast.show({
      title: "Private session",
      message: privateErrorMessage(cause),
      variant: "error",
      duration: 5000,
    })
  }

  const attach = async (file: string) => {
    const bytes = await readFile(file)
    const info = await context.client.privateSession.putBlob({
      sessionID,
      data: Buffer.from(bytes).toString("base64"),
      name: path.basename(file),
      mime: mimeFor(file),
    })
    touch()
    await refreshBlobs()
    context.ui.toast.show({ message: `Encrypted attachment stored: ${info.name ?? info.id}`, variant: "success" })
  }

  const listBlobs = async () => {
    if (blobs().length === 0) {
      await context.ui.dialog.alert({
        title: "Attachments",
        message: "No encrypted attachments in this session.",
      })
      return
    }
    const blob = await context.ui.dialog.select<PrivateSessionBlobInfo>({
      title: "Encrypted attachments",
      placeholder: "Select an attachment to preview",
      options: blobs().map((item) => ({
        title: `${item.name ?? item.id}  (${item.size} bytes)`,
        value: item,
        description: `${item.mime ?? "application/octet-stream"} · id ${item.id}`,
        footer: item.id,
      })),
    })
    if (!blob) return
    const result = await context.client.privateSession.getBlob({ sessionID, blobID: blob.id })
    touch()
    const bytes = Buffer.from(result.data, "base64")
    let text: string
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
      text = `Binary attachment (${bytes.byteLength} bytes).\n\nBase64:\n${result.data.slice(0, 8192)}${result.data.length > 8192 ? "\n…" : ""}`
    }
    await showBlobPreview(context, {
      title: blob.name ?? blob.id,
      info: `${blob.mime ?? "application/octet-stream"} · ${blob.size} bytes · id ${blob.id}`,
      text,
    })
  }

  const exportSession = async (output?: string) => {
    const file = output && output.length > 0 ? output : path.join(process.cwd(), `${sessionID}.opencode-private.json`)
    const bundle = await context.client.privateSession.export({ sessionID })
    await writeFile(file, JSON.stringify(bundle, null, 2), { mode: 0o600 })
    await context.ui.dialog.alert({
      title: "Encrypted export saved",
      message: `Saved ciphertext to ${file}. Keep the password safe; it is required to import.`,
    })
  }

  const changePassword = async () => {
    const oldPassword = await askSecret(context, {
      title: "Current password",
      description: "Confirm the existing password before changing it.",
      placeholder: "Current password",
    })
    if (oldPassword === undefined) return
    const newPassword = await askConfirmedSecret(context, {
      title: "New password",
      description: "The in-memory key stays unlocked; new unlocks use the new password.",
      confirmTitle: "Confirm new password",
    })
    if (!newPassword) return
    await context.client.privateSession.changePassword({ sessionID, oldPassword, newPassword })
    touch()
    context.ui.toast.show({ message: "Private session password changed", variant: "success" })
  }

  const createRecovery = async () => {
    const password = await askSecret(context, {
      title: "Create recovery code",
      description: "Confirm the current password. This replaces any existing recovery code.",
      placeholder: "Current password",
    })
    if (password === undefined) return
    const generated = await context.client.privateSession.createRecovery({ sessionID, password })
    await showRecoveryCode(context, generated.code)
  }

  const rotate = async () => {
    const password = await askSecret(context, {
      title: "Rotate encryption key",
      description: "Confirm the current password. Everything is re-encrypted under a new key.",
      placeholder: "Current password",
    })
    if (password === undefined) return
    const newPassword = await askConfirmedSecret(context, {
      title: "New password (optional)",
      description: "Leave empty to keep the current password.",
      confirmTitle: "Confirm new password (optional)",
      allowEmpty: true,
    })
    if (newPassword === undefined) return
    const recoveryCode = await askSecret(context, {
      title: "Recovery code (optional)",
      description: "Enter the current recovery code to keep it working. Leave empty to remove recovery access.",
      placeholder: "Leave empty to remove",
      allowEmpty: true,
    })
    if (recoveryCode === undefined) return
    const confirmed = await context.ui.dialog.confirm({
      title: "Rotate now?",
      message: "All metadata, messages and attachments are re-encrypted and this session is locked afterwards.",
      label: { confirm: "rotate", cancel: "cancel" },
    })
    if (!confirmed) return
    await context.client.privateSession.rotate({
      sessionID,
      password,
      ...(newPassword ? { newPassword } : {}),
      ...(recoveryCode ? { recoveryCode } : {}),
    })
    lockLocally()
    await context.ui.dialog.alert({
      title: "Private session key rotated",
      message: "The session was re-encrypted and is now locked.",
    })
    await lockAndLeave()
  }

  const runCommand = async (input: string) => {
    const trimmed = input.trim()
    const space = trimmed.search(/\s/)
    const command = space === -1 ? trimmed : trimmed.slice(0, space)
    const arg = space === -1 ? "" : trimmed.slice(space + 1).trim()
    try {
      switch (command) {
        case "/help":
          await context.ui.dialog.alert({ title: "Private session commands", message: PRIVATE_HELP })
          return
        case "/lock":
          await lockAndLeave()
          return
        case "/attach":
          if (!arg) {
            await context.ui.dialog.alert({ title: "Attach file", message: "Usage: /attach <path>" })
            return
          }
          await attach(arg)
          return
        case "/blobs":
          await listBlobs()
          return
        case "/remove-blob":
          if (!arg) {
            await context.ui.dialog.alert({ title: "Remove attachment", message: "Usage: /remove-blob <blobID>" })
            return
          }
          await context.client.privateSession.removeBlob({ sessionID, blobID: arg })
          touch()
          await refreshBlobs()
          context.ui.toast.show({ message: "Encrypted attachment removed", variant: "success" })
          return
        case "/export":
          await exportSession(arg)
          return
        case "/password":
          await changePassword()
          return
        case "/recovery":
          await createRecovery()
          return
        case "/rotate":
          await rotate()
          return
        default:
          await context.ui.dialog.alert({
            title: "Unknown command",
            message: `${command}\n\nAvailable commands:\n${PRIVATE_HELP}`,
          })
      }
    } catch (cause) {
      if (isLockedError(cause)) lockLocally()
      else await alertError(context, "Private session command failed", cause)
    }
  }

  const submitInput = async () => {
    if (locked() || busy()) return
    const raw = textarea && !textarea.isDestroyed ? textarea.plainText : ""
    const text = raw.trim()
    if (!text) return
    if (text.startsWith("/")) {
      if (textarea && !textarea.isDestroyed) textarea.setText("")
      await runCommand(text)
      return
    }
    setBusy(true)
    try {
      await context.client.privateSession.appendMessage({ sessionID, role: "user", text })
      if (textarea && !textarea.isDestroyed) textarea.setText("")
      await refreshMessages()
      textarea?.focus()
    } catch (cause) {
      failChat(cause)
    } finally {
      setBusy(false)
    }
  }

  onMount(() => {
    void load()
    timer = setInterval(() => {
      const current = Date.now()
      setNow(current)
      const deadlineMs = deadline()
      if (!locked() && deadlineMs !== undefined && current >= deadlineMs) void lockAndLeave()
    }, 1000)
  })

  onCleanup(() => {
    if (timer) clearInterval(timer)
    void context.client.privateSession.lock({ sessionID }).catch(() => undefined)
  })

  context.keymap.layer(() => ({
    enabled: () => !busy(),
    commands: [
      {
        bind: "escape",
        title: "Lock and return to private vault",
        group: "Private",
        run: () => void lockAndLeave(),
      },
    ],
  }))

  context.keymap.layer(() => ({
    enabled: () => locked() && !busy(),
    commands: [
      { bind: "return", title: "Unlock private session", group: "Private", run: () => void unlock() },
      { bind: "u", title: "Unlock private session", group: "Private", run: () => void unlock() },
    ],
  }))

  return (
    <box flexGrow={1} minHeight={0} flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1}>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <box flexDirection="row" gap={1}>
          <text
            fg={locked() ? theme.text.feedback.warning.base : theme.text.feedback.success.base}
            attributes={TextAttributes.BOLD}
          >
            {locked() ? "Private · locked" : "Private · unlocked"}
          </text>
          <Show when={!locked() && metadata()}>
            {(meta) => (
              <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                {meta().title || "(untitled)"}
              </text>
            )}
          </Show>
        </box>
        <text fg={theme.text.muted}>
          <Show when={props.day}>{(day) => <span>{day()} · </span>}</Show>
          {sessionID}
        </text>
      </box>
      <Show when={!locked() && metadata()}>
        {(meta) => (
          <text fg={theme.text.muted} wrapMode="none" truncate>
            {meta().directory}
            {remaining() === undefined ? "" : ` · locks in ${formatRemaining(remaining()!)}`}
          </text>
        )}
      </Show>
      <box
        border={["top"]}
        borderColor={theme.border.base}
        marginTop={1}
        flexGrow={1}
        minHeight={0}
        flexDirection="column"
      >
        <Show
          when={!locked()}
          fallback={
            <box flexGrow={1} minHeight={0} alignItems="center" justifyContent="center" gap={1}>
              <Show when={loading()}>
                <text fg={theme.text.muted}>Loading…</text>
              </Show>
              <Show when={!loading()}>
                <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                  This private session is locked.
                </text>
                <Show when={error()}>
                  {(message) => (
                    <text fg={theme.text.feedback.error.base} wrapMode="word">
                      {message()}
                    </text>
                  )}
                </Show>
                <text fg={theme.text.muted}>Press enter to enter the password, or esc to return to the vault.</text>
              </Show>
            </box>
          }
        >
          <scrollbox
            ref={(element) => {
              scroll = element
            }}
            flexGrow={1}
            minHeight={0}
            contentOptions={{ minHeight: 0 }}
            paddingTop={1}
            paddingBottom={1}
          >
            <Show
              when={messages().length > 0}
              fallback={<text fg={theme.text.muted}>No messages yet. Write one below, or type /help.</text>}
            >
              <For each={messages()}>
                {(message) => (
                  <box flexDirection="column" marginBottom={1}>
                    <text fg={theme.text.muted}>
                      {message.role} · {formatTime(message.time)} · {message.id}
                    </text>
                    <text fg={theme.text.base} wrapMode="word" selectable={false}>
                      {message.text}
                    </text>
                  </box>
                )}
              </For>
            </Show>
          </scrollbox>
          <box
            flexDirection="column"
            flexShrink={0}
            border={["top"]}
            borderColor={theme.border.base}
            paddingTop={1}
            gap={1}
          >
            <textarea
              ref={(value: TextareaRenderable) => {
                textarea = value
              }}
              height={2}
              maxHeight={6}
              placeholder="Write a private message, or /help for commands"
              placeholderColor={theme.text.muted}
              textColor={theme.text.base}
              focusedTextColor={theme.text.base}
              backgroundColor="transparent"
              focusedBackgroundColor="transparent"
              cursorColor={theme.text.base}
              keyBindings={[
                { name: "return", action: "submit" },
                { name: "return", shift: true, action: "newline" },
              ]}
              onSubmit={() => {
                void submitInput()
              }}
            />
            <box flexDirection="row" justifyContent="space-between">
              <text fg={theme.text.muted}>enter send · shift+enter newline · esc lock &amp; back · /help commands</text>
              <text fg={theme.text.muted}>
                {messages().length} messages · {blobs().length} attachments
              </text>
            </box>
          </box>
        </Show>
      </box>
    </box>
  )
}

export default Plugin.define({
  id: "opencode.private-sessions",
  setup(context) {
    const [previous, setPrevious] = createSignal<Route>({ type: "home" })

    const rememberPrevious = () => {
      const current = context.ui.router.current()
      if (current.type === "plugin" && (current.name === ROUTE_VAULT || current.name === ROUTE_SESSION)) return
      setPrevious({ ...current })
    }

    const leaveVault = () => {
      context.ui.dialog.clear()
      context.ui.router.navigate(previous())
    }

    context.ui.router.register({
      name: ROUTE_VAULT,
      render: ({ data }) => {
        const previousRoute = previous()
        return (
          <VaultPage
            context={context}
            initialSessionID={typeof data?.sessionID === "string" ? data.sessionID : undefined}
            previousSessionID={previousRoute.type === "session" ? previousRoute.sessionID : undefined}
            onBack={leaveVault}
          />
        )
      },
    })
    context.ui.router.register({
      name: ROUTE_SESSION,
      render: ({ data }) => (
        <PrivateSessionPage
          context={context}
          sessionID={typeof data?.sessionID === "string" ? data.sessionID : ""}
          day={typeof data?.day === "string" ? data.day : undefined}
        />
      ),
    })
    context.ui.slot({
      append: "app",
      render() {
        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "private.open",
              title: "Private sessions",
              description: "Open the encrypted private session vault",
              group: "Session",
              palette: true,
              slash: { name: "private", aliases: ["vault", "secrets"] },
              run() {
                const current = context.ui.router.current()
                if (current.type === "plugin" && current.name === ROUTE_VAULT) return
                rememberPrevious()
                context.ui.dialog.clear()
                context.ui.router.navigate({ type: "plugin", name: ROUTE_VAULT })
              },
            },
          ],
        }))
        return null
      },
    })
  },
})
