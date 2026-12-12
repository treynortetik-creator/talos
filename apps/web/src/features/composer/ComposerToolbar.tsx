import { type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type RefObject, useRef } from 'react'
import { cn } from '../../ui/cn.ts'
import { IconBug, IconCamera, IconClip, IconFile, IconImage, IconPlus, IconSend } from '../../ui/icons.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/index.ts'
import { useBugReport } from '../bugreport/store.ts'
import type { useSlashPicker } from '../session/SlashPicker.tsx'

type Which = 'photos' | 'camera' | 'files'

export function ComposerToolbar(p: {
  placeholder: string | undefined
  text: string
  setText: (v: string) => void
  clearNote: () => void
  taRef: RefObject<HTMLTextAreaElement | null>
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
  onSend: () => void
}) {
  const { text, picker } = p
  const attach = useRef<HTMLButtonElement>(null)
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
        className="composer-box mt-2 mb-1 block w-full resize-none overflow-y-auto bg-transparent px-2.5 text-text placeholder:text-text-2 focus-visible:outline-none"
      />

      <div data-testid="composer-row" className="flex items-center justify-between gap-2">
        <Popover open={p.menuOpen} onOpenChange={p.setMenuOpen}>
          <PopoverTrigger asChild>
            <button
              ref={attach}
              type="button"
              aria-label="Attach"
              className="grid size-11 shrink-0 place-items-center rounded-pill text-text-2 hover:bg-surface-2"
            >
              <IconPlus />
            </button>
          </PopoverTrigger>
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
            {(p.iosWeb
              ? ([['files', IconClip, 'Add attachment']] as const)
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
            <button
              type="button"
              onClick={() => {
                p.choseOnce.current = true
                p.setMenuOpen(false)
                void useBugReport.getState().start(attach.current)
              }}
              className="flex min-h-11 items-center gap-3 rounded-button border-t border-line px-3 text-left hover:bg-surface-2"
            >
              <IconBug /> Report a problem
            </button>
          </PopoverContent>
        </Popover>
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
            // From the keyboard (Enter or Space on Send: detail 0) focus goes back to the box, so a second Enter or Space lands
            // in the box
            if (e.detail === 0) p.taRef.current?.focus({ preventScroll: true })
          }}
          className={cn(
            'grid size-[min(2.75rem,52px)] shrink-0 place-items-center rounded-pill bg-accent text-on-accent transition-opacity duration-[var(--dur-1)]',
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
      </div>
    </>
  )
}
