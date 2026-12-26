import { createSignal, Show } from "solid-js"
import { useKeyboard, usePaste } from "@opentui/solid"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, type DialogContext } from "./dialog"

export type DialogSecretProps = {
  title: string
  description?: string
  placeholder?: string
  allowEmpty?: boolean
  onConfirm?: (value: string) => void
  onCancel?: () => void
}

/** Masked single-line input for passwords and recovery codes. The value never renders as text. */
export function DialogSecret(props: DialogSecretProps) {
  const theme = useTheme().surface("dialog")
  const [value, setValue] = createSignal("")
  const chars = () => [...value()]
  const masked = () =>
    chars()
      .map(() => "•")
      .join("")

  const submit = () => {
    if (!props.allowEmpty && value().length === 0) return
    props.onConfirm?.(value())
  }

  useKeyboard((event) => {
    if (event.name === "escape") return
    if (event.name === "return" || event.name === "kpenter" || event.name === "linefeed") {
      event.preventDefault()
      event.stopPropagation()
      submit()
      return
    }
    if (event.name === "backspace") {
      event.preventDefault()
      event.stopPropagation()
      setValue(chars().slice(0, -1).join(""))
      return
    }
    if (event.ctrl && event.name === "u") {
      event.preventDefault()
      event.stopPropagation()
      setValue("")
      return
    }
    if (event.ctrl || event.meta || event.super || event.hyper) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const text =
      event.sequence.length > 0 && !/[\p{Cc}]/u.test(event.sequence)
        ? event.sequence
        : event.name === "space"
          ? " "
          : ""
    if (!text) return
    event.preventDefault()
    event.stopPropagation()
    setValue((current) => current + text)
  })

  usePaste((event) => {
    const text = new TextDecoder().decode(event.bytes).replace(/[\r\n]+/g, "")
    if (!text) return
    event.preventDefault()
    event.stopPropagation()
    setValue((current) => current + text)
  })

  return (
    <DialogLayout
      header={<DialogHeader title={props.title} onClose={props.onCancel} />}
      footer={{
        actions: {
          secondary: [{ title: "cancel", key: "esc", onTrigger: props.onCancel }],
          primary: [
            {
              title: "submit",
              key: "enter",
              disabled: !props.allowEmpty && value().length === 0,
              onTrigger: submit,
            },
          ],
        },
      }}
    >
      <box gap={1}>
        <Show when={props.description}>
          {(description) => (
            <text fg={theme.text.muted} wrapMode="word">
              {description()}
            </text>
          )}
        </Show>
        <box border={["bottom"]} borderColor={theme.border.base} paddingBottom={0}>
          <Show
            when={value().length > 0}
            fallback={<text fg={theme.text.muted}>{props.placeholder ?? "Enter value"}</text>}
          >
            <text fg={theme.text.base} selectable={false}>
              {masked()}
              <span style={{ fg: theme.text.action.primary.focused }}>▌</span>
            </text>
          </Show>
        </box>
      </box>
    </DialogLayout>
  )
}

DialogSecret.show = (
  dialog: DialogContext,
  options: Omit<DialogSecretProps, "onConfirm" | "onCancel">,
): Promise<string | undefined> =>
  new Promise<string | undefined>((resolve) => {
    let settled = false
    const done = (value: string | undefined) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    dialog.replace(
      () => (
        <DialogSecret
          {...options}
          onConfirm={(value) => {
            done(value)
            dialog.clear()
          }}
          onCancel={() => {
            done(undefined)
            dialog.clear()
          }}
        />
      ),
      () => done(undefined),
    )
  })
