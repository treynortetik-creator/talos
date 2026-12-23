// Ported from t3code apps/web/src/components/settings/SettingsPanels.tsx, commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Settings > Keyboard shortcuts: which key sends a message, as radios like the chat width row.
import { type SendShortcut, setSendShortcut, useSendShortcut } from '../../lib/sendShortcut.ts'
import { buttonVariants } from '../../ui/button.tsx'
import { cn } from '../../ui/cn.ts'

export function SendShortcutRow({ mac }: { mac: boolean }) {
  const choice = useSendShortcut()
  const keys = mac ? '⌘ and Return' : 'Ctrl and Enter'
  const options: { id: SendShortcut; label: string; says: string }[] = [
    { id: 'enter', label: 'Enter', says: 'Enter sends. Shift+Enter starts a new line.' },
    {
      id: 'mod-enter-multiline',
      label: `${keys} for long messages`,
      says: `Enter sends a short message. Once it has a second line, Enter starts a new line and ${keys} send it.`,
    },
    { id: 'mod-enter', label: `Always ${keys}`, says: `Enter starts a new line. ${keys} send.` },
  ]
  return (
    <div className="mb-5 flex flex-col gap-2">
      <h3 className="m-0 text-sm font-semibold text-text-2">Send messages with</h3>
      <div id="send-shortcut" role="radiogroup" aria-label="Send messages with" className="flex flex-wrap gap-2">
        {options.map((o) => (
          <label
            key={o.id}
            className={cn(
              buttonVariants({ variant: choice === o.id ? 'primary' : 'outline' }),
              'relative has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus',
            )}
          >
            <input
              type="radio"
              name="send-shortcut"
              aria-label={o.label}
              checked={choice === o.id}
              onChange={() => setSendShortcut(o.id)}
              className="absolute inset-0 size-full opacity-0"
            />
            {o.label}
          </label>
        ))}
      </div>
      <p className="m-0 text-sm text-text-2">
        {options.find((o) => o.id === choice)?.says} On this device only. On a touch screen, Enter always starts a new
        line.
      </p>
    </div>
  )
}
