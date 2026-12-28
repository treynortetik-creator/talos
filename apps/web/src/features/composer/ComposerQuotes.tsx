// Each pending quote is a plain list item (label, a short look at the text, a Remove button), in the style of the attachment
// chips. Nothing is expired or re-read: a quote is plain text kept in memory.
import { IconClose } from '../../ui/icons.tsx'
import type { TerminalQuote } from './terminalQuote.ts'

const PREVIEW_CHARS = 160

export function QuoteList({ quotes, onRemove }: { quotes: TerminalQuote[]; onRemove: (id: string) => void }) {
  return (
    <ul data-testid="composer-quotes" className="m-0 mb-2 flex list-none flex-col gap-2 p-0">
      {quotes.map((q) => (
        <li
          key={q.id}
          data-testid="composer-quote"
          className="flex items-start gap-2 rounded-button border border-line bg-surface px-3 py-2 text-sm"
        >
          <div className="min-w-0 flex-1">
            <p className="m-0 font-medium [overflow-wrap:anywhere]">{q.label}</p>
            <p className="m-0 truncate font-mono text-xs text-text-2">{q.text.slice(0, PREVIEW_CHARS)}</p>
            {q.truncated && <p className="m-0 text-xs text-warn">Cut at 16,000 characters.</p>}
          </div>
          <button
            type="button"
            aria-label={`Remove quote ${q.label}`}
            className="grid size-8 shrink-0 place-items-center"
            onClick={() => onRemove(q.id)}
          >
            <IconClose width={16} height={16} />
          </button>
        </li>
      ))}
    </ul>
  )
}
