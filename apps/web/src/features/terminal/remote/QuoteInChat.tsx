// "Quote in chat" under the remote terminal: the owner's selected output becomes a removable quote in a chat draft. It sends
// nothing: the quote goes out only when the owner presses Send in that chat. Not offered in a shell view (a shell is the owner's own
// login, and what it shows can include secrets typed or printed there).
import { useState } from 'react'
import { Button } from '../../../ui/button.tsx'
import { useComposerStore } from '../../composer/composerStore.ts'
import { makeQuote, quoteHome } from '../../composer/terminalQuote.ts'

export function QuoteInChat({
  target,
  name,
  shell,
  text,
  onQuoted,
}: {
  /** A thread id, or 'main'. */
  target: string
  /** The session's name, for the quote's label. */
  name: string
  shell: boolean
  text: string
  onQuoted?: () => void
}) {
  const [said, setSaid] = useState<string | null>(null)
  if (shell) return null
  const quote = () => {
    const q = makeQuote(name, text)
    if (!q) return
    const home = quoteHome(target, useComposerStore.getState().lastBox)
    if (home === null) {
      setSaid('Open a chat first, then quote again.')
      return
    }
    useComposerStore.getState().addQuote(home, q)
    setSaid('Added to the draft. Press Send in the chat when you want it to go.')
    onQuoted?.()
  }
  return (
    <div className="flex shrink-0 items-center gap-3 border-t border-line bg-surface px-4 py-2">
      <Button
        variant="outline"
        data-testid="terminal-quote-in-chat"
        disabled={text.trim().length === 0}
        onClick={quote}
      >
        Quote in chat
      </Button>
      {said && (
        <p role="status" className="m-0 text-sm text-text-2">
          {said}
        </p>
      )}
    </div>
  )
}
