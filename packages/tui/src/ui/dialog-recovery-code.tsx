import { createSignal } from "solid-js"
import { useClipboard } from "../context/clipboard"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DialogLayout, DialogHeader, useDialog, type DialogContext } from "./dialog"
import { useToast } from "./toast"

export function DialogRecoveryCode(props: { code: string; onClose?: () => void }) {
  const theme = useTheme().surface("dialog")
  const clipboard = useClipboard()
  const toast = useToast()
  const dialog = useDialog()
  const [copied, setCopied] = createSignal(false)

  const close = () => {
    props.onClose?.()
    dialog.clear()
  }

  const copy = () => {
    void clipboard
      .write(props.code)
      .then(() => {
        setCopied(true)
        toast.show({ message: "Recovery code copied to clipboard", variant: "success" })
      })
      .catch(() => toast.show({ message: "Could not copy recovery code", variant: "error" }))
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "return", title: "Close recovery code", group: "Dialog", run: close },
      { bind: "c", title: "Copy recovery code", group: "Dialog", run: copy },
    ],
  }))

  return (
    <DialogLayout
      header={<DialogHeader title="Recovery code" onClose={close} />}
      footer={{
        actions: {
          primary: [
            copied()
              ? { title: "copied", key: "c", onTrigger: copy }
              : { title: "copy code", key: "c", onTrigger: copy },
            { title: "I saved it", key: "enter", onTrigger: close },
          ],
        },
      }}
    >
      <box gap={1}>
        <text fg={theme.text.feedback.warning.base} wrapMode="word">
          Save this code now. It will not be shown again.
        </text>
        <text fg={theme.text.base} wrapMode="word">
          Anyone with this code can reset the session password, so keep it as safe as the password itself. It is stored
          only as a password-protected key slot on this machine.
        </text>
        <box paddingLeft={1} paddingRight={1} backgroundColor={theme.background.raised.base}>
          <text fg={theme.text.base} selectable={false}>
            {props.code}
          </text>
        </box>
        <text fg={theme.text.muted}>press c to copy, enter when you have saved it</text>
      </box>
    </DialogLayout>
  )
}

DialogRecoveryCode.show = (dialog: DialogContext, code: string): Promise<void> =>
  new Promise<void>((resolve) => {
    dialog.replace(
      () => <DialogRecoveryCode code={code} onClose={resolve} />,
      () => resolve(),
    )
  })
