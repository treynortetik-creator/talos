// Settings > Appearance: the three chat widths, as radios like the text size row.

import { CHAT_WIDTHS, setChatWidth, useChatWidth } from '../../lib/chatWidth.ts'
import { buttonVariants } from '../../ui/button.tsx'
import { cn } from '../../ui/cn.ts'

export function ChatWidthRow() {
  const width = useChatWidth()
  return (
    <div className="flex flex-col gap-2" data-testid="chat-width">
      <h3 className="m-0 mt-2 text-base font-medium">Chat width</h3>
      <div id="chat-width-group" role="radiogroup" aria-label="Chat width" className="flex flex-wrap gap-2">
        {CHAT_WIDTHS.map((w) => (
          <label
            key={w.id}
            className={cn(
              buttonVariants({ variant: width === w.id ? 'primary' : 'outline' }),
              'relative has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus',
            )}
          >
            <input
              type="radio"
              name="chat-width"
              aria-label={w.label}
              checked={width === w.id}
              onChange={() => setChatWidth(w.id)}
              className="absolute inset-0 size-full opacity-0"
            />
            {w.label}
          </label>
        ))}
      </div>
      <p className="m-0 text-sm text-text-2">
        On this device. How wide a thread's text, code, tables and composer may grow on a big screen. No effect on a
        phone.
      </p>
    </div>
  )
}
