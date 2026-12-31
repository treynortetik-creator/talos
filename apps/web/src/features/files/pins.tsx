// Library pins (#1819): the Pin in Library button on a chat card, and the Pinned section at the top of the Library. The list is
// config.json's `library_pins` (packages/protocol library-pins.ts), the setting every device already shows, so a pin made on the Mac
// is on the phone. Each Pin or Unpin is one owner-signed config.patch that replaces the whole list; the button follows the saved
// config, so a refused change leaves it where it was and says why.
import {
  LIBRARY_PINS_MAX,
  type LibraryPinT,
  pinsWith,
  pinsWithout,
  pinTitleOf,
  type SentFileT,
  sentFileType,
} from '@talos-app/protocol'
import { useMemo, useRef, useState } from 'react'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import type { Said } from '../../lib/failure.ts'
import { isNativeShell } from '../../lib/native.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { IconBook } from '../../ui/icons.tsx'
import { waitForNewRev } from '../drive/driving.ts'
import { pagePageUrl } from '../pages/pagesData.ts'
import { ImageViewer } from '../threads/ImageViewer.tsx'
import { patchFailure } from '../threads/manage/useThreadPatch.ts'
import { mediaUrl } from '../threads/media.ts'
import { useListViewer } from '../threads/useImageViewer.ts'
import { Opener } from './Opener.tsx'
import { useOpenSent } from './useOpenSent.ts'

export const PIN_TEXT = {
  heading: 'Pinned',
  empty: 'Nothing pinned yet. Use Pin in Library on a document in a chat.',
  pin: 'Pin in Library',
  unpin: 'Unpin',
  pinAgain: 'Pin again',
  unpinned: 'Unpinned',
  pinLabel: (t: string) => `Pin ${t} in Library`,
  unpinLabel: (t: string) => `Unpin ${t} from Library`,
  pinAgainLabel: (t: string) => `Pin ${t} again`,
  full: `You have ${LIBRARY_PINS_MAX} pins. Unpin one first.`,
} as const

/** What a card knows about its document: enough to make a pin. */
export type PinTarget = {
  id: string
  kind: LibraryPinT['kind']
  title: string
  mime?: string | undefined
  size?: number | undefined
}

/** The pin target of a file card: its media id, name, type and size (the type and size let the Library open it as the file list does). */
export const fileTarget = (att: { media_id: string; name: string; mime: string; size: number }): PinTarget => ({
  id: att.media_id,
  kind: 'file',
  title: att.name,
  mime: att.mime,
  size: att.size,
})

/** Where the app opens a pin: a file by its media id, a page by its page id (never a stored address). */
export const pinPath = (t: { id: string; kind: LibraryPinT['kind'] }) =>
  t.kind === 'page' ? pagePageUrl(t.id) : mediaUrl(t.id)
/**
 * A file pin as the file list's own row type, so a pinned file opens by the same path as a listed one (Opener, useOpenSent: the
 * type picks the PDF viewer or the sandboxed page, and a file the relay no longer holds is asked back from the Mac). Its date is
 * unknown, so it is always checked once; it names no message, so it never links to one.
 */
export function pinFile(p: LibraryPinT): SentFileT {
  return {
    message_id: `pin_${p.id}`,
    thread_id: 'general',
    author: 'agent',
    created_at: '1970-01-01T00:00:00.000Z',
    index: 0,
    file: {
      media_id: p.id,
      kind: 'file',
      role: 'attachment',
      mime: p.mime ?? 'application/octet-stream',
      name: p.title,
      size: p.size ?? 0,
      sha256: '0'.repeat(64),
    },
    removed: false,
  } as SentFileT
}

const OPEN = 'flex min-h-11 min-w-0 flex-1 items-center truncate text-left font-medium hover:underline'
const NONE: readonly LibraryPinT[] = []

/** The owner's pins (newest pin first), and the two ways to change them. A change that fails sets `error` and changes nothing. */
export function usePins() {
  const client = useTalosClient()
  const pins = useTalos((s) => s.config?.library_pins) ?? NONE
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Said | null>(null)
  const saving = useRef(false) // state lags a same-tick second tap
  /** `change` builds the new list from the list as it is now; null means it cannot (the list is full). */
  const write = async (change: (now: readonly LibraryPinT[]) => LibraryPinT[] | null): Promise<boolean> => {
    if (saving.current) return false
    saving.current = true
    setBusy(true)
    setError(null)
    // built from the list as it is when the tap lands, not as the screen last drew it
    const attempt = async (): Promise<boolean> => {
      const next = change(client.store.getState().config?.library_pins ?? NONE)
      if (!next) {
        setError(PIN_TEXT.full)
        return false
      }
      await client.patchConfig({ library_pins: next })
      return true
    }
    try {
      try {
        return await attempt()
      } catch (e) {
        // another device (or a quick second pin here) saved first: wait for the new config and build the change on it, once
        if (!(e instanceof TalosClientError) || e.code !== 'config_conflict') throw e
        await waitForNewRev(client, 600)
        return await attempt()
      }
    } catch (e) {
      setError(patchFailure(e))
      return false
    } finally {
      saving.current = false
      setBusy(false)
    }
  }
  return {
    pins,
    busy,
    error,
    isPinned: (id: string) => pins.some((p) => p.id === id),
    pin: (t: PinTarget) =>
      write((now) =>
        pinsWith(now, {
          id: t.id,
          kind: t.kind,
          title: pinTitleOf(t.title),
          path: pinPath(t),
          pinned_at: new Date().toISOString(),
          ...(t.kind === 'file' && t.mime ? { mime: t.mime.slice(0, 200) } : {}),
          ...(t.kind === 'file' && t.size !== undefined ? { size: t.size } : {}),
        }),
      ),
    /** Puts a pin back exactly as it was (its own time). */
    repin: (p: LibraryPinT) => write((now) => pinsWith(now, p)),
    unpin: (id: string) => write((now) => pinsWithout(now, id)),
  }
}

const BUTTON =
  'flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-pill px-2 text-text-2 hover:text-text disabled:opacity-50'

/** "Pin in Library" on a document card; "Unpin" once it is pinned. */
export function PinButton(props: { target: PinTarget; className?: string }) {
  // a client with no store is not connected to anything that could keep a pin (a bare view): no button, never a broken one
  return useTalosClient().store ? <PinControl {...props} /> : null
}

function PinControl({ target, className }: { target: PinTarget; className?: string }) {
  const p = usePins()
  const pinned = p.isPinned(target.id)
  const title = pinTitleOf(target.title)
  return (
    <>
      <button
        type="button"
        aria-label={pinned ? PIN_TEXT.unpinLabel(title) : PIN_TEXT.pinLabel(title)}
        aria-pressed={pinned}
        disabled={p.busy}
        onClick={() => void (pinned ? p.unpin(target.id) : p.pin(target))}
        className={className ?? BUTTON}
      >
        <IconBook width={16} height={16} aria-hidden="true" />
        <span className="hidden sm:inline">{pinned ? PIN_TEXT.unpin : PIN_TEXT.pin}</span>
      </button>
      {p.error && (
        <FailureNote said={p.error} className="m-0 basis-full px-2 pb-1 text-xs text-danger" detailsClassName="px-2" />
      )}
    </>
  )
}

/** The Library's Pinned section: the pins, Unpin on each, and Pin again on one just unpinned (until the Library closes). */
export function PinnedSection({ hideEmpty }: { hideEmpty?: boolean }) {
  const p = usePins()
  // pins unpinned from here, kept to offer Pin again (a pin another device removed meanwhile just goes)
  const [gone, setGone] = useState<LibraryPinT[]>([])
  const files = useMemo(() => p.pins.filter((x) => x.kind === 'file').map(pinFile), [p.pins])
  const o = useOpenSent(files)
  const { viewer, openViewer, closeViewer } = useListViewer()
  const list = useRef<HTMLElement>(null)
  const back = gone.filter((g) => !p.pins.some((x) => x.id === g.id))
  const rows: Array<{ pin: LibraryPinT; unpinned: boolean }> = [
    ...p.pins.map((pin) => ({ pin, unpinned: false })),
    ...back.map((pin) => ({ pin, unpinned: true })),
  ]
  const unpin = async (pin: LibraryPinT) => {
    if (await p.unpin(pin.id)) setGone((g) => [pin, ...g.filter((x) => x.id !== pin.id)])
  }
  const repin = async (pin: LibraryPinT) => {
    if (await p.repin(pin)) setGone((g) => g.filter((x) => x.id !== pin.id))
  }
  if (hideEmpty && rows.length === 0) return null
  return (
    <section
      ref={list}
      aria-label={PIN_TEXT.heading}
      data-testid="pinned-section"
      className="flex max-h-[40%] shrink-0 flex-col gap-1 overflow-y-auto px-3 pt-2"
    >
      <h3 className="m-0 text-xs font-semibold tracking-wide text-text-2 uppercase">{PIN_TEXT.heading}</h3>
      {rows.length === 0 ? (
        <p className="m-0 text-sm text-text-2">{PIN_TEXT.empty}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0">
          {rows.map(({ pin, unpinned }) => (
            <li key={pin.id} data-testid="pinned-row" className="flex items-center gap-2 border-b border-line/60">
              {unpinned ? (
                <span className="min-w-0 flex-1 truncate text-text-2">
                  {PIN_TEXT.unpinned}: {pin.title}
                </span>
              ) : pin.kind === 'page' ? (
                <a
                  href={pagePageUrl(pin.id)}
                  // the iPhone shell hands new windows to Safari, which has a separate sign-in
                  target={isNativeShell() ? '_self' : '_blank'}
                  rel="noopener noreferrer"
                  className={OPEN}
                >
                  {pin.title}
                </a>
              ) : (
                <Opener f={pinFile(pin)} o={o} onPicture={openViewer} className={OPEN}>
                  {pin.title}
                </Opener>
              )}
              <button
                type="button"
                disabled={p.busy}
                aria-label={unpinned ? PIN_TEXT.pinAgainLabel(pin.title) : PIN_TEXT.unpinLabel(pin.title)}
                onClick={() => void (unpinned ? repin(pin) : unpin(pin))}
                className="min-h-11 shrink-0 rounded-pill px-3 text-sm text-accent-text hover:underline disabled:opacity-50"
              >
                {unpinned ? PIN_TEXT.pinAgain : PIN_TEXT.unpin}
              </button>
            </li>
          ))}
        </ul>
      )}
      {p.error && <FailureNote said={p.error} className="m-0 text-xs text-danger" />}
      <ImageViewer
        att={viewer}
        onClose={closeViewer}
        pictures={files.map((f) => f.file).filter((f) => sentFileType(f) === 'images')}
        list={list}
      />
    </section>
  )
}
