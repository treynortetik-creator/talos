import {
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { chordLabel, isMacPlatform } from '../../lib/keymap.ts'
import { macSpellCheck } from '../../lib/native/macSpellCheck.ts'
import { usePrivateDetailsHidden } from '../../lib/privateDetails.ts'
import { composerRequiresModifier, useSendShortcut } from '../../lib/sendShortcut.ts'
import { cn } from '../../ui/cn.ts'
import { IconBug, IconCamera, IconClock, IconFile, IconImage, IconPlus, IconSend, IconStop } from '../../ui/icons.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/index.ts'
import { BUG_LABEL } from '../bugreport/BugButton.tsx'
import { openBugReport } from '../bugreport/store.ts'
import type { useSlashPicker } from '../session/SlashPicker.tsx'
import { AsideDrafts } from './AsideDrafts.tsx'
import { touchOnly } from './fileDrag.ts'
import { MENTION_LIST, mentionOptionId, type ThreadMentionPickerState } from './ThreadMentionPicker.tsx'
import type { AsideDraft } from './useAsideDrafts.ts'
import type { ComposerStop } from './useComposerStop.ts'
import type { useNextMessage } from './useNextMessage.ts'

type Which = 'photos' | 'camera' | 'files'

export function ComposerToolbar(p: {
  suggestion?: ReturnType<typeof useNextMessage>
  placeholder: string | undefined
  text: string
  setText: (v: string) => void
  clearNote: () => void
  taRef: RefObject<HTMLTextAreaElement | null>
  syncFromDom: () => void
  /** The box's words as the owner's own typing left them. */
  onTyped: (text: string) => void
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void
  picker: ReturnType<typeof useSlashPicker>
  mentions: ThreadMentionPickerState
  menuOpen: boolean
  setMenuOpen: (open: boolean) => void
  choseOnce: { current: boolean }
  pickerRef: (which: Which) => (n: HTMLInputElement | null) => void
  onPick: (e: ChangeEvent<HTMLInputElement>) => void
  choosePicker: (which: Which) => void
  iosWeb: boolean
  /** The box holds something that can be set aside for later. */
  canSetAside: boolean
  onSetAside: () => void
  /** Saved for later, listed in the + menu. Empty on an iPhone, where the line above the box lists them. */
  saved: AsideDraft[]
  onPutBack: (id: string) => void
  onDeleteSaved: (id: string) => void
  canSend: boolean
  /** Send waits for a file, but can be pressed already. Not once it was. */
  canHold: boolean
  /** What Send waits for (an attachment still uploading, a photo the phone is still getting), in words; a tap says so. */
  waiting: string | undefined
  tooLong: boolean
  /** The session answering this thread is working: with nothing to send, the button is Stop. */
  stop: ComposerStop
  onSend: () => void
}) {
  const { text, picker, mentions } = p
  const hidden = usePrivateDetailsHidden()
  const suggestionId = useId()
  const mentioned = mentions.items[mentions.active]
  // Said on Send only when Enter alone does not send
  const sendKey =
    composerRequiresModifier(useSendShortcut(), text) && !touchOnly()
      ? `${chordLabel({ code: 'Enter' }, isMacPlatform())} to send`
      : undefined
  const attach = useRef<HTMLButtonElement>(null)
  // Sending empties the box, which would turn Send into Stop under a second tap: for a moment after a send it stays Send
  const [justSent, setJustSent] = useState(false)
  useEffect(() => {
    if (!justSent) return
    const t = setTimeout(() => setJustSent(false), 600)
    return () => clearTimeout(t)
  }, [justSent])
  // The same when a held message goes by itself, under a tap that was meant for Send
  const { waiting } = p
  const off = p.tooLong || !(p.canSend || p.canHold)
  useEffect(() => {
    if (waiting) return () => setJustSent(true)
  }, [waiting])
  // iPhone Safari's own sheet offers photos, camera and files, so + opens it at once, unless there is a draft to set aside
  const straightToFiles = p.iosWeb && !p.canSetAside
  const attachButton = (
    <button
      ref={attach}
      type="button"
      aria-label="Attach"
      onClick={straightToFiles ? () => p.choosePicker('files') : undefined}
      className="composer-attach grid size-11 shrink-0 place-items-center rounded-pill text-text-2 hover:bg-surface-2"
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

      <span id={suggestionId} className="sr-only" aria-live="polite" data-no-capture="">
        {p.suggestion && `Suggested message “${p.suggestion.text}”. Press Tab to use it.`}
      </span>
      <textarea
        ref={p.taRef}
        value={text}
        rows={1}
        onChange={(e) => {
          p.setText(e.target.value)
          p.onTyped(e.target.value)
          mentions.onTyped(e.target)
          p.clearNote()
        }}
        onSelect={(e) => mentions.onCaret(e.currentTarget)}
        onInput={p.syncFromDom}
        onBeforeInput={p.syncFromDom}
        onFocus={p.syncFromDom}
        onBlur={p.syncFromDom}
        onCompositionEnd={p.syncFromDom}
        onKeyUp={p.syncFromDom}
        // before the key does anything: words written with no event are read, or a redraw it causes puts the old text back
        onKeyDownCapture={p.syncFromDom}
        onKeyDown={(e) => {
          if (!p.suggestion?.onKey(e)) p.onKeyDown(e)
        }}
        onPaste={p.onPaste}
        placeholder={p.suggestion ? '' : hidden ? 'Message' : (p.placeholder ?? 'Message')}
        style={p.suggestion ? { gridRow: 1 } : undefined}
        data-private-placeholder // the Mac's name may be in it: a bug picture leaves it out
        aria-label="Message"
        aria-describedby={p.suggestion ? suggestionId : undefined}
        {...(picker.open && picker.items.length > 0
          ? { 'aria-controls': 'slash-list', 'aria-activedescendant': picker.items[picker.active]?.id }
          : mentions.open && mentioned
            ? { 'aria-controls': MENTION_LIST, 'aria-activedescendant': mentionOptionId(mentioned) }
            : {})}
        enterKeyHint={touchOnly() ? 'enter' : 'send'}
        spellCheck={macSpellCheck()}
        className="composer-box mt-2 mb-1 block min-h-[44px] w-full resize-none overflow-y-auto bg-transparent px-2.5 text-text placeholder:text-text-2 focus-visible:outline-none"
      />

      {p.suggestion && (
        <button
          type="button"
          tabIndex={-1}
          data-no-capture=""
          className="composer-box z-10 mt-2 mb-1 min-h-11 max-w-full justify-self-start px-2.5 text-left wrap-anywhere whitespace-pre-wrap text-text-2"
          style={{ gridRow: 1 }}
          aria-label={`Use “${p.suggestion.text}”`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={p.suggestion.accept}
        >
          {p.suggestion.text}
          <kbd className="ml-2 hidden rounded border border-line px-1 text-xs md:inline">Tab</kbd>
        </button>
      )}

      {straightToFiles ? (
        attachButton
      ) : (
        <Popover open={p.menuOpen} onOpenChange={p.setMenuOpen}>
          <PopoverTrigger asChild>{attachButton}</PopoverTrigger>
          <PopoverContent
            aria-label="Composer actions"
            data-no-capture=""
            side="top"
            align="start"
            className="flex max-h-[var(--radix-popover-content-available-height)] w-64 flex-col gap-1 overflow-y-auto p-1"
            // The native picker or reporter takes focus after an action. A dismissal returns it to +.
            onCloseAutoFocus={(e) => {
              if (!p.choseOnce.current) return
              p.choseOnce.current = false
              e.preventDefault()
            }}
          >
            {(p.iosWeb
              ? ([['files', IconFile, 'Photos or files']] as const)
              : ([
                  ['photos', IconImage, 'Photo library'],
                  ['camera', IconCamera, 'Camera'],
                  ['files', IconFile, 'Files'],
                ] as const)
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
            {(p.canSetAside || p.saved.length > 0) && (
              <div className="flex flex-col gap-1 border-t border-line pt-1">
                {p.canSetAside && (
                  <button
                    type="button"
                    data-testid="menu-set-aside"
                    onClick={() => {
                      p.choseOnce.current = true
                      p.setMenuOpen(false)
                      p.onSetAside()
                    }}
                    className="flex min-h-11 items-center gap-3 rounded-button px-3 text-left hover:bg-surface-2"
                  >
                    <IconClock /> Save for later
                  </button>
                )}
                <AsideDrafts
                  menu
                  drafts={p.saved}
                  text={p.text}
                  onPutBack={(id) => {
                    p.choseOnce.current = true
                    p.setMenuOpen(false)
                    p.onPutBack(id)
                  }}
                  onDelete={p.onDeleteSaved}
                />
              </div>
            )}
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
          aria-disabled={off || undefined}
          // A click must not pull focus off the box.
          onMouseDown={(e) => e.preventDefault()}
          title={p.waiting ?? sendKey}
          data-waiting={p.waiting !== undefined || undefined}
          onClick={(e) => {
            if (!p.canSend) {
              if (p.waiting) p.onSend() // sends nothing yet: the box says what it is waiting for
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
            off && 'opacity-40',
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
    </>
  )
}
