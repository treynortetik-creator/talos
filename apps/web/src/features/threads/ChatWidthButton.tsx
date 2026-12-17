// The thread header's quick toggle for the chat width: each press goes comfortable, wide, full width, comfortable.
// Shown in the header from 768 px up (below that the phone header is used, and a phone is always full width). The palette's "Change chat width" does the same.
import { CHAT_WIDTHS, cycleChatWidth, useChatWidth } from '../../lib/chatWidth.ts'

export function ChatWidthButton() {
  const width = useChatWidth()
  const label = CHAT_WIDTHS.find((w) => w.id === width)?.label ?? ''
  return (
    <button
      type="button"
      data-testid="chat-width-toggle"
      aria-label={`Chat width: ${label}. Change`}
      title={`Chat width: ${label}`}
      onClick={cycleChatWidth}
      className="grid size-9 place-items-center rounded-pill text-text-2 hover:bg-surface-2 hover:text-text"
    >
      <svg
        viewBox="0 0 24 24"
        width="20"
        height="20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        aria-hidden="true"
      >
        <path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  )
}
