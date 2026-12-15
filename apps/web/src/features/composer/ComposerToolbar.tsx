import {
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEventHandler,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react'
import { cn } from '../../ui/cn.ts'
import { IconBug, IconCamera, IconFile, IconImage, IconPlus, IconSend, IconStop } from '../../ui/icons.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/index.ts'
import { BUG_LABEL } from '../bugreport/BugButton.tsx'
import { openBugReport } from '../bugreport/store.ts'
import type { useSlashPicker } from '../session/SlashPicker.tsx'
import type { ComposerStop } from './useComposerStop.ts'

type Which = 'photos' | 'camera' | 'files'

export function ComposerToolbar(p: {
  placeholder: string | undefined
  text: string
  setText: (v: string) => void
  clearNote: () => void
  taRef: RefObject<HTMLTextAreaElement | null>
  focusPadding: MouseEventHandler<HTMLDivElement>
  syncFromDom: () => void
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void
  picker: ReturnType<typeof useSlashPicker>
  menuOpen: boolean
  setMenuOpen: (open: boolean) => void
  choseOnce: { current: boolean }
  pickerRef: (which: Which) => (n: HTMLInputElement | null) => void
  onPick: (e: ChangeEvent<HTMLInputElement>) => void
  choosePicker: (which: Which) => void
  iosWeb: boolean
  canSend: boolean
  /** An attachment is still uploading: Send waits for it, and a tap says so. */
  waiting: boolean
  tooLong: boolean
  /** The session answering this thread is working: with nothing to send, the button is Stop. */
  stop: ComposerStop
  onSend: () => void
}) {
  const { text, picker } = p
  const attach = useRef<HTMLButtonElement>(null)
  // Sending empties the box, which would turn Send into Stop under a second tap: for a moment after a send it stays Send
  const [justSent, setJustSent] = useState(false)
  useEffect(() => {
    if (!justSent) return
    const t = setTimeout(() => setJustSent(false), 600)
    return () => clearTimeout(t)
  }, [justSent])
  const attachButton = (
    <button
      ref={attach}
      type="button"
      aria-label="Attach"
      onClick={p.iosWeb ? () => p.choosePicker('files') : undefined}
      className="grid size-11 shrink-0 place-items-center rounded-pill text-text-2 hover:bg-surface-2"
    >
      <IconPlus />
    </button>
  )
  return (
    <>
      <input
        ref={p.pickerRef('photos')}
        data-testid="pick-photos"
        type="file"
        accept="image/*"
        multiple
        hidden
        tabIndex={-1}
        onChange={p.onPick}
      />
      <input
        ref={p.pickerRef('camera')}
        data-testid="pick-camera"
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        tabIndex={-1}
        onChange={p.onPick}
      />
      <input
        ref={p.pickerRef('files')}
        data-testid="pick-files"
        type="file"
        multiple
        hidden
        tabIndex={-1}
        onChange={p.onPick}
      />
      <textarea
        ref={p.taRef}
        value={text}
        rows={1}
        onChange={(e) => {
          p.setText(e.target.value)
          p.clearNote()
        }}
        onInput={p.syncFromDom}
        onBeforeInput={p.syncFromDom}
        onFocus={p.syncFromDom}
        onBlur={p.syncFromDom}
        onCompositionEnd={p.syncFromDom}
        onKeyUp={p.syncFromDom}
        onKeyDown={p.onKeyDown}
        onPaste={p.onPaste}
        placeholder={p.placeholder ?? 'Message'}
        aria-label="Message"
        {...(picker.open && picker.items.length > 0
          ? { 'aria-controls': 'slash-list', 'aria-activedescendant': picker.items[picker.active]?.id }
          : {})}
        enterKeyHint="send"
        className="composer-box mt-2 mb-1 block min-h-[44px] w-full resize-none overflow-y-auto bg-transparent px-2.5 text-text placeholder:text-text-2 focus-visible:outline-none"
      />

      {/* biome-ignore lint/a11y/noStaticElementInteractions: the empty row extends the textarea's pointer target */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the textarea itself remains the keyboard target */}
      <div
        data-testid="composer-row"
        className="composer-row flex items-center justify-between gap-2"
        onClick={p.focusPadding}
      >
        {p.iosWeb ? (
          attachButton
        ) : (
          <Popover open={p.menuOpen} onOpenChange={p.setMenuOpen}>
            <PopoverTrigger asChild>{attachButton}</PopoverTrigger>
            <PopoverContent
              aria-label="Composer actions"
              data-no-capture=""
              side="top"
              align="start"
              className="flex w-56 flex-col gap-1 p-1"
              // The native picker or reporter takes focus after an action. A dismissal returns it to +.
              onCloseAutoFocus={(e) => {
                if (!p.choseOnce.current) return
                p.choseOnce.current = false
                e.preventDefault()
              }}
            >
              {(
                [
                  ['photos', IconImage, 'Photo library'],
                  ['camera', IconCamera, 'Camera'],
                  ['files', IconFile, 'Files'],
                ] as const
              ).map(([which, Icon, label]) => (
                <button
                  key={which}
                  type="button"
                  data-testid={`attach-${which}`}
                  onClick={() => p.choosePicker(which)}
                  className="flex min-h-11 items-center gap-3 rounded-button px-3 text-left hover:bg-surface-2"
                >
                  <Icon /> {label}
                </button>
              ))}
              <button
                type="button"
                data-testid="menu-report-bug"
                onClick={() => {
                  p.choseOnce.current = true
                  p.setMenuOpen(false)
                  void openBugReport(attach.current)
                }}
                className="hidden min-h-11 items-center gap-3 rounded-button border-t border-line px-3 text-left hover:bg-surface-2 md:flex"
              >
                <IconBug /> {BUG_LABEL}
              </button>
            </PopoverContent>
          </Popover>
        )}
        {p.stop.can && !p.canSend && !p.waiting && !justSent ? (
          <button
            type="button"
            aria-label="Stop"
            data-testid="composer-stop"
            disabled={p.stop.busy}
            // A click must not pull focus off the box.
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => p.stop.stop(e.detail === 0)}
            className="composer-send grid size-[min(2.75rem,52px)] shrink-0 place-items-center rounded-pill bg-accent text-on-accent disabled:opacity-40"
          >
            <IconStop />
          </button>
        ) : (
          <button
            type="button"
            aria-label="Send"
            aria-disabled={!p.canSend || p.tooLong || undefined}
            // A click must not pull focus off the box.
            onMouseDown={(e) => e.preventDefault()}
            title={p.waiting ? 'Waiting for the upload' : undefined}
            data-waiting={p.waiting || undefined}
            onClick={(e) => {
              if (!p.canSend) {
                if (p.waiting) p.onSend() // sends nothing: the box says it is waiting for the upload
                return
              }
              p.onSend()
              setJustSent(true)
              // From the keyboard (Enter or Space on Send: detail 0) focus goes back to the box, so a second Enter or Space lands
              // in the box
              if (e.detail === 0) p.taRef.current?.focus({ preventScroll: true })
            }}
            className={cn(
              'composer-send grid size-[min(2.75rem,52px)] shrink-0 place-items-center rounded-pill bg-accent text-on-accent transition-opacity duration-[var(--dur-1)]',
              (!p.canSend || p.tooLong) && 'opacity-40',
            )}
          >
            {p.waiting ? (
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                width="20"
                height="20"
                className="animate-spin motion-reduce:animate-none"
              >
                <circle
                  cx="12"
                  cy="12"
                  r="9"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeDasharray="42 100"
                  strokeLinecap="round"
                />
              </svg>
            ) : (
              <IconSend />
            )}
          </button>
        )}
      </div>
    </>
  )
}
