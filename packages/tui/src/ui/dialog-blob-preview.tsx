import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "./dialog"

export function DialogBlobPreview(props: { title: string; info: string; text: string; onClose?: () => void }) {
  const theme = useTheme().surface("dialog")
  const dialog = useDialog()

  const close = () => {
    props.onClose?.()
    dialog.clear()
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [{ bind: "return", title: "Close blob preview", group: "Dialog", run: close }],
  }))

  return (
    <DialogLayout
      header={<DialogHeader title={props.title} onClose={close} />}
      footer={{ actions: { primary: [{ title: "close", key: "enter", onTrigger: close }] } }}
    >
      <box gap={1}>
        <text fg={theme.text.muted}>{props.info}</text>
        <scrollbox height={16} contentOptions={{ minHeight: 0 }}>
          <text fg={theme.text.base} wrapMode="word" selectable={false}>
            {props.text}
          </text>
        </scrollbox>
      </box>
    </DialogLayout>
  )
}
