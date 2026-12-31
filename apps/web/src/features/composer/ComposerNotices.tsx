// The lines above the box: a calm note, an error, the too-long offer, and the reply bar.
import { MAX_MESSAGE_CHARS } from '../../lib/socketClient.ts'
import { IconAlert, IconClose } from '../../ui/icons.tsx'
import { ShowDetails } from '../../ui/ShowDetails.tsx'
import { focusBox } from '../threads/quote.ts'
import type { PhonePick, ReplyTarget } from './composerStore.ts'
import type { Note } from './useComposerSend.ts'

export function NoteLine({ note }: { note: Note }) {
  // A multi-line answer (`/mcp`, one server per line) is whole in the thread; here only its first line, so the note stays short.
  const [first = '', ...more] = note.text.split('\n')
  return (
    <p
      role="status"
      data-testid="composer-note"
      className={`m-0 mb-2 text-sm ${note.kind === 'error' ? 'text-danger' : 'text-text-2'}`}
    >
      {more.length > 0 ? `${first} …` : first}
    </p>
  )
}

/** Lines after the first are the exact cause, behind "Show details". */
export function ErrorLine({ error }: { error: string }) {
  const [first = '', ...more] = error.split('\n')
  return (
    <>
      <p role="alert" className="m-0 mb-2 flex items-center gap-2 text-sm text-danger">
        <IconAlert width={16} height={16} /> {first}
      </p>
      {more.length > 0 && <ShowDetails>{more.join(' ')}</ShowDetails>}
    </>
  )
}

/** The phone is still getting a picked photo or file (it can take a while from iCloud). */
export function PickingBar({ what, onStop }: { what: PhonePick['what']; onStop: () => void }) {
  return (
    <div data-testid="picking" className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-text-2">
      <span role="status">Getting your {what}…</span>
      <button type="button" onClick={onStop} className="min-h-11 rounded-pill border border-line px-3 text-text">
        Stop waiting
      </button>
    </div>
  )
}

/** Send was pressed while a photo or file is still on its way. `what`: "photo is", "files are". */
export function HeldSendBar({ what, onCancel }: { what: string; onCancel: () => void }) {
  return (
    <div data-testid="held-send" className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-text-2">
      <span role="status">Sending when the {what} ready</span>
      <button
        type="button"
        // A click must not pull focus off the box.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          if (document.activeElement === e.currentTarget) focusBox() // pressed with the keyboard: this button goes
          onCancel()
        }}
        className="min-h-11 rounded-pill border border-line px-3 text-text"
      >
        Cancel
      </button>
    </div>
  )
}

export function PastedFileBar({ failed, onUndo }: { failed: boolean; onUndo: (() => void) | undefined }) {
  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-3 text-sm text-text-2">
      {!failed && <span role="status">Added as a text file</span>}
      {onUndo && (
        <button type="button" onClick={onUndo} className="min-h-9 text-accent-text underline pointer-coarse:min-h-11">
          Put it back into the message
        </button>
      )}
    </div>
  )
}

export function TooLongBar({
  length,
  uploading,
  onSendAsFile,
}: {
  length: number
  uploading: boolean
  onSendAsFile: () => void
}) {
  return (
    <div
      role="alert"
      data-testid="too-long"
      className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-danger"
    >
      <span>
        This is {length.toLocaleString('en-US')} characters. A message can hold{' '}
        {MAX_MESSAGE_CHARS.toLocaleString('en-US')}.
      </span>
      <button
        type="button"
        data-testid="send-as-file"
        onClick={onSendAsFile}
        disabled={uploading}
        className="min-h-11 rounded-pill border border-line px-3 text-text"
      >
        Send as a text file
      </button>
    </div>
  )
}

export function ReplyBar({ target, onCancel }: { target: ReplyTarget; onCancel: () => void }) {
  return (
    <div
      data-testid="reply-bar"
      className="mb-2 flex min-h-9 items-center gap-2 rounded-button border-l-2 border-accent bg-surface px-3 text-sm"
    >
      <span className="min-w-0 flex-1 truncate">
        <span className="text-text-2">Replying to {target.author === 'owner' ? 'yourself' : 'a message'}: </span>
        {target.excerpt}
      </span>
      <button type="button" aria-label="Cancel reply" className="grid size-8 place-items-center" onClick={onCancel}>
        <IconClose width={16} height={16} />
      </button>
    </div>
  )
}
