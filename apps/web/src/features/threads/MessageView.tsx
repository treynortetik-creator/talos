import type { AttachmentRefT, CardT, InboxItemT, MessageRefT, MessageT } from '@talos-app/protocol'
import { knownSummary, ownValue, QUESTION_LINE, readContextText } from '@talos-app/protocol'
import { createContext, memo, type RefObject, useContext, useEffect, useId, useRef, useState } from 'react'
import { useInRouterContext, useNavigate } from 'react-router'
import { announceCopy } from '../../lib/announceCopy.ts'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { clockTime, formatBytes, formatDuration } from '../../lib/format.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { getPlatform } from '../../lib/platform.ts'
import { copyReplyRich } from '../../lib/replyClipboard.ts'
import { replyExcerpt } from '../../lib/replyExcerpt.ts'
import type { SocketClient } from '../../lib/socketClient.ts'
import { copyTable } from '../../lib/tableClipboard.ts'
import { cn } from '../../ui/cn.ts'
import { IconArrowUpRight, IconCheck, IconChecks, IconClock, IconCopy, IconFile, IconMic } from '../../ui/icons.tsx'
import { Popover, PopoverAnchor, PopoverContent } from '../../ui/index.ts'
import { Link } from '../../ui/link.tsx'
import { Mascot } from '../../ui/Mascot.tsx'
import { attachNotes, type Chip, composerResets, noteChip, useComposerStore } from '../composer/composerStore.ts'
import { threadFilesPath } from '../files/threadFilesLink.ts'
import { titleNow, useNoteTitle } from '../memory/noteTitle.ts'
import { PageCard } from '../pages/PageCard.tsx'
import { AppEchoRow, AppViewCard, CardView, EventRow } from '../registry.ts'
import { SharedContentBox } from '../share/SharedContentBox.tsx'
import { WidgetCard } from '../widgets/WidgetCard.tsx'
import { AttachmentView } from './Attachments.tsx'
import { ChoiceButtons } from './ChoiceButtons.tsx'
import { ContextCard } from './ContextCard.tsx'
import { CopyFile } from './CopyFile.tsx'
import { Markdown } from './Markdown.tsx'
import { relayHolds } from './media.ts'
import { PRESS_MS, REVEAL } from './messageRow.ts'
import { NearView } from './NearView.tsx'
import { OwnerText } from './OwnerText.tsx'
import { QuestionLine } from './QuestionLine.tsx'
import { QuietLines } from './QuietLines.tsx'
import { quotesAtSelection } from './QuoteSelection.tsx'
import { focusBox, quoteOf } from './quote.ts'
import { runContextOf } from './runBlock.ts'
import { SpeakButton } from './SpeakButton.tsx'
import { SystemRowActions } from './SystemRowActions.tsx'
import { useAgentName } from './useThreads.ts'

function pageParts(m: MessageT) {
  if (m.share_content?.text?.startsWith('Selected '))
    return m.attachments?.filter((a) => a.kind === 'image' && a.name.startsWith('Part of '))
}

/**
 * The files of a message taken back with Edit. One that never left the phone's queue has its files on the relay. One the agent never
 * got may be hours old (the Mac gave it up or refused it) or have waited out the relay's whole buffer, its files deleted with it: the
 * relay is asked, and only a file it says it holds is ready to send. Any other says so, never a "ready" one the relay would answer
 * with a 410 and the agent would never get.
 */
async function chipsOf(m: MessageT): Promise<Chip[]> {
  const selection = pageParts(m)?.[0]
  return Promise.all(
    (m.attachments ?? []).map(async (a): Promise<Chip> => {
      const chip = { key: `re-${a.media_id}`, name: a.name ?? 'file' }
      const there = m.receipt !== 'not_delivered' || (await relayHolds(a.media_id))
      const page = a === selection ? m.share_content : undefined
      if (there) return { ...chip, state: 'ready', ref: a, page }
      const note =
        there === false
          ? 'No longer stored. Attach it again.'
          : "Couldn't check that it is still stored. Attach it again."
      return { ...chip, state: 'error', note, lost: true }
    }),
  )
}

/** Delete and Edit for a message that did not go: Edit takes it back into the box (text and files), Delete drops it. */
function FailedActions({ m, removeOnly = false }: { m: MessageT; removeOnly?: boolean }) {
  const client = useTalosClient()
  // The quoted message, so a failed reply can be edited and still be a reply.
  const parent = useTalos((s) =>
    m.reply_to ? ownValue(s.messages, m.thread_id)?.find((x) => x.id === m.reply_to) : undefined,
  )
  const [deleteFailed, setDeleteFailed] = useState(false)
  const editing = useRef(false)
  if (!('discardMessage' in client)) return null
  const discard = () => (client as SocketClient).discardMessage(m.id)
  const edit = async () => {
    if (editing.current) return // a second tap while the relay is asked about the files
    editing.current = true
    try {
      await takeBack()
    } finally {
      editing.current = false
    }
  }
  const takeBack = async () => {
    // The files first: the words must not be in the box, ready to send, while it is not known yet which files go with them.
    const resets = composerResets()
    const chips = await chipsOf(m)
    if (composerResets() !== resets) return // signed out meanwhile: the previous owner's words are not given back
    await discard()
    const st = useComposerStore.getState()
    // The text joins whatever the owner has typed since; it never replaces it.
    st.prefillComposer(m.thread_id, m.text ?? '', 'append')
    if (m.reply_to)
      st.setReplyTo(m.thread_id, {
        id: m.reply_to,
        author: parent?.author === 'owner' ? 'owner' : parent?.author === 'agent' ? 'agent' : 'other',
        excerpt: parent?.text ? excerptOf(parent.text, parent.format) : 'An earlier message',
      })
    if (chips.length > 0) st.setChips(m.thread_id, (cur) => [...cur, ...chips])
    if (m.refs)
      attachNotes(
        m.thread_id,
        m.refs.map((r) => noteChip(r, titleNow(client, r))),
      )
  }
  return (
    <span className="ml-auto flex flex-col items-end">
      <span className="flex justify-end gap-1">
        {/* A voice note has no words to take back: its recording is gone once it fails for good, so only Delete is honest. */}
        {!removeOnly && m.kind !== 'voice_note' && (
          <button
            type="button"
            data-testid="send-failed-edit"
            onClick={() => void edit()}
            className="min-h-11 rounded-pill px-3 text-sm text-text underline"
          >
            Edit
          </button>
        )}
        <button
          type="button"
          data-testid="send-failed-delete"
          onClick={() => {
            setDeleteFailed(false)
            // A refused delete leaves the row failed, so Delete can be tapped again; the line says it did not go.
            discard().catch(() => setDeleteFailed(true))
          }}
          className="min-h-11 rounded-pill px-3 text-sm text-danger underline"
        >
          {removeOnly ? 'Remove' : 'Delete'}
        </button>
      </span>
      {deleteFailed && (
        <span role="alert" className="text-sm text-danger">
          Couldn't delete. Try again.
        </span>
      )}
    </span>
  )
}

/** What a not-yet-confirmed owner message says about itself (visible text, not only an icon). */
function SendState({ m }: { m: MessageT }) {
  const host = useHost()
  const client = useTalosClient()
  const failed = useConnectionMeta((s) => s.failed[m.id])
  const queued = useConnectionMeta((s) => s.queuedIds.includes(m.id))
  const waiting = useTalos((s) => s.waitingFiles?.[m.id])
  const progress = useTalos((s) => (s.fileProgress?.id === m.id ? s.fileProgress : undefined))
  const waitingForPin = useTalos((s) => s.deviceId !== null && !s.devicePinned)
  if (waiting && !failed)
    return (
      <div className="flex flex-wrap items-center justify-end gap-1">
        <span role="status" className="text-sm text-text-2">
          {waitingForPin
            ? placeWords('Waiting for your Mac to confirm this device', host)
            : progress
              ? `Uploading file ${progress.current} of ${progress.total}`
              : 'Waiting for a connection'}
        </span>
        <FailedActions m={m} removeOnly />
      </div>
    )
  if (failed === 'retry') {
    return (
      <div className="flex flex-wrap items-center justify-end">
        <button
          type="button"
          data-testid="send-failed"
          onClick={() => 'retryMessage' in client && (client as SocketClient).retryMessage(m.id)}
          className="block min-h-11 rounded-pill px-3 text-sm text-danger underline"
        >
          Failed, tap to retry
        </button>
        <FailedActions m={m} removeOnly={Boolean(waiting)} />
      </div>
    )
  }
  if (failed === 'replace' || failed === 'final') {
    return (
      <div className="flex flex-wrap items-center justify-end">
        <p role="status" data-testid="send-failed" className="m-0 text-sm text-danger">
          {m.kind === 'voice_note'
            ? "Couldn't send this voice note."
            : failed === 'replace'
              ? 'This file can’t be sent. Copy any text you need, then remove the message and choose a different file.'
              : "Couldn't send this message."}
        </p>
        {waiting &&
          failed !== 'replace' && ( // a limit or a full server passes, and the file is still on this device
            <button
              type="button"
              onClick={() => 'retryMessage' in client && (client as SocketClient).retryMessage(m.id)}
              className="block min-h-11 rounded-pill px-3 text-sm text-accent-text underline"
            >
              Try again
            </button>
          )}
        <FailedActions m={m} removeOnly={Boolean(waiting)} />
      </div>
    )
  }
  if (m.receipt === 'not_delivered' && !failed && !queued) {
    return (
      <div className="flex flex-wrap items-center justify-end">
        <p role="status" data-testid="send-not-delivered" className="m-0 text-sm text-danger">
          {m.kind === 'voice_note'
            ? 'This voice note did not reach your agent. Record it again.'
            : 'This message did not reach your agent. Choose Edit to send it again.'}
        </p>
        <FailedActions m={m} />
      </div>
    )
  }
  // Still on the relay, and it will be delivered: no Edit or Delete, since neither could take it back from there.
  if (m.receipt === 'waiting' && !queued) {
    return (
      <p role="status" data-testid="send-waiting-pair" className="m-0 text-sm text-text-2">
        {placeWords('Waiting until the device that sent this is paired with your Mac', host)}
      </p>
    )
  }
  if (queued && waitingForPin) {
    return (
      <p role="status" data-testid="send-held" className="m-0 text-sm text-text-2">
        {placeWords('Waiting for your Mac to confirm this device', host)}
      </p>
    )
  }
  return null
}

function Receipt({ m }: { m: MessageT }) {
  const queued = useConnectionMeta((s) => s.queuedIds.includes(m.id))
  const waiting = useTalos((s) => Boolean(s.waitingFiles?.[m.id]))
  const failed = useConnectionMeta((s) => Boolean(s.failed[m.id]))
  if (failed) return null
  if (queued || waiting)
    return (
      <span className="inline-flex items-center gap-1" role="img" aria-label="Waiting to send">
        <IconClock width={14} height={14} />
      </span>
    )
  if (m.receipt === 'not_delivered' || m.receipt === 'waiting') return null // SendState says it in words
  if (m.receipt === 'seen')
    return (
      <span className="inline-flex items-center text-ok" role="img" aria-label="Seen">
        <IconChecks width={14} height={14} />
      </span>
    )
  if (m.receipt === 'delivered')
    return (
      <span className="inline-flex items-center" role="img" aria-label="Delivered">
        <IconChecks width={14} height={14} />
      </span>
    )
  if (m.receipt === 'sent')
    return (
      <span className="inline-flex items-center" role="img" aria-label="Sent">
        <IconCheck width={14} height={14} />
      </span>
    )
  return null
}

const excerptOf = replyExcerpt

async function copyText(t: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(t)
    return true
  } catch {
    try {
      const ta = document.createElement('textarea')
      ta.value = t
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      ta.remove()
      return ok
    } catch {
      return false
    }
  }
}

/** An agent's markdown reply goes as formatted text too (so it pastes well into Mail or Word); anything else, or a refusal, as plain text. */
async function copyReply(m: MessageT): Promise<boolean> {
  const text = m.text || pageParts(m)?.[0]?.name || ''
  if (m.author === 'agent' && m.format === 'markdown' && (await copyReplyRich(text))) return true
  return copyText(text)
}

/** How long "Copied" (or the failure) stays beside the time before the icon comes back. */
const COPY_NOTE_MS = 2000

/**
 * Copy in the row under a message. Same text and same helper as the menu's Copy. On touch the button is 44 tall: it makes the
 * row 44 tall, so it never covers what sits above or below.
 */
function CopyButton({ m }: { m: MessageT }) {
  const [state, setState] = useState<'ok' | 'fail' | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )
  const copy = async () => {
    const ok = await copyReply(m)
    announceCopy(ok)
    setState(ok ? 'ok' : 'fail')
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setState(null), COPY_NOTE_MS)
  }
  return (
    <>
      <button
        type="button"
        data-testid="msg-copy-inline"
        aria-label="Copy message"
        onClick={copy}
        className={cn(
          '-my-1 inline-flex min-h-6 shrink-0 items-center gap-1.5 rounded-pill px-1.5 font-sans text-text-2 hover:text-text',
          // On touch the box is the height of the row (Listen is 44 tall in the same row on agent rows, and an owner row lets
          // the row use the bubble's bottom padding), so it never reaches up over text, a link or Run, nor down into the next
          // row, and it sits beside Time and Listen without overlapping them.
          'pointer-coarse:my-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-center',
          REVEAL,
        )}
      >
        {state === 'ok' ? <IconCheck width={14} height={14} /> : <IconCopy width={14} height={14} />}
        <span>Copy</span>
      </button>
      <span data-testid="msg-copy-note" className={cn(state === null && 'sr-only')}>
        {state === 'ok' ? 'Copied' : state === 'fail' ? "Couldn't copy" : ''}
      </span>
    </>
  )
}

/** A finger that moves more than this many pixels is a scroll or a swipe, not a long-press. */
const PRESS_SLOP_PX = 10
/** After the finger lifts from a long-press, the taps the browser fakes (mouse, focus, click) are not a dismissal. */
const LIFT_GRACE_MS = 600

/**
 * Copy, Share and Reply for one message. The "..." button sits in the row under the message (`MessageMenuButton`), and the
 * same menu opens on a long press or right-click. Only for rows with text. The menu is anchored to the row itself.
 */
function MessageActions({
  m,
  owner,
  children,
  onRewind,
}: {
  m: MessageT
  owner: boolean
  children: React.ReactNode
  onRewind?: ((m: MessageT) => void) | undefined
}) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null)
  const press = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pressFrom = useRef<{ x: number; y: number } | null>(null)
  const touching = useRef(false) // a finger is down on this row
  const armed = useRef(false) // the menu was opened by a finger that has not finished lifting
  const grace = useRef<ReturnType<typeof setTimeout> | null>(null)
  const selectedBefore = useRef(false) // text in this row was already selected when the mouse went down
  const replied = useRef(false) // Reply closed the menu: focus goes to the box, not back to the button
  const setReplyTo = useComposerStore((s) => s.setReplyTo)
  const rowRef = useRef<HTMLDivElement | null>(null)
  const [quote, setQuote] = useState('') // the passage selected in this row when the menu was asked for
  const readSelection = () => {
    const sel = window.getSelection?.()
    const row = rowRef.current
    if (!sel || sel.isCollapsed || !sel.anchorNode || !row?.contains(sel.anchorNode)) return ''
    if (sel.anchorNode.parentElement?.closest('[data-ask-document]')) return ''
    return quoteOf(sel.toString())
  }
  useEffect(
    () => () => {
      if (press.current) clearTimeout(press.current)
      if (grace.current) clearTimeout(grace.current)
    },
    [],
  )
  const text = m.text || pageParts(m)?.[0]?.name || ''
  // The menu copies a table too, one row for each in this message: on a touch screen it is the only way
  const [tables, setTables] = useState<HTMLTableElement[]>([])
  const [tableSaid, setTableSaid] = useState<{ n: number; ok: boolean } | null>(null)
  useEffect(() => {
    setTables(open ? Array.from(rowRef.current?.querySelectorAll('table') ?? []) : [])
    if (!open) setTableSaid(null)
  }, [open])
  const cancelPress = () => {
    if (press.current) clearTimeout(press.current)
    press.current = null
    pressFrom.current = null
  }
  const openMenu = () => {
    armed.current = touching.current
    setOpen(true)
  }
  const lifted = () => {
    touching.current = false
    cancelPress()
    if (!armed.current) return
    if (grace.current) clearTimeout(grace.current)
    grace.current = setTimeout(() => {
      armed.current = false
      grace.current = null
    }, LIFT_GRACE_MS)
  }
  const menuId = useId()
  const button = useRef<HTMLButtonElement>(null)
  const leftByTap = useRef(false) // a tap elsewhere closed the menu: the focus stays where that tap put it
  const change = (o: boolean) => {
    setOpen(o)
    if (!o) setCopied(null)
    if (o && !armed.current && !touching.current) setQuote((q) => q || readSelection())
  }
  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverAnchor asChild>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: long-press and right-click are the touch and mouse routes to the menu; the keyboard route is the Message actions button inside */}
        <div
          ref={rowRef}
          data-quote-author={owner ? 'owner' : 'agent'}
          className="group relative"
          onPointerDownCapture={() => {
            // Read before the press can collapse the selection; the menu offers to quote what was selected.
            setQuote(readSelection())
          }}
          onContextMenu={(e) => {
            if ((e.target as HTMLElement).closest('a, button, input, textarea, [data-ask-document]')) return
            // Text was already selected in this message: the browser's own menu (with its Copy of just the selection) is what
            // they want. Read at mouse-down, because Safari selects the word under a right-click by itself.
            const had = selectedBefore.current
            selectedBefore.current = false
            if (had && !touching.current) return
            e.preventDefault()
            openMenu()
          }}
          onPointerDown={(e) => {
            // A finger on Copy, Listen or a link is a press on that control, not the start of a long-press on the row.
            if ((e.target as HTMLElement).closest('a, button, input, textarea, [data-ask-document]')) return
            if (e.pointerType !== 'touch') {
              const sel = window.getSelection()
              selectedBefore.current = Boolean(
                sel && !sel.isCollapsed && sel.anchorNode && e.currentTarget.contains(sel.anchorNode),
              )
              return
            }
            touching.current = true
            cancelPress()
            pressFrom.current = { x: e.clientX, y: e.clientY }
            press.current = setTimeout(() => {
              press.current = null
              openMenu()
            }, PRESS_MS)
          }}
          onPointerUp={(e) => {
            if (e.pointerType === 'touch') lifted()
          }}
          onPointerMove={(e) => {
            const from = pressFrom.current
            if (!from) return
            if (Math.hypot(e.clientX - from.x, e.clientY - from.y) > PRESS_SLOP_PX) cancelPress()
          }}
          onPointerCancel={(e) => {
            if (e.pointerType === 'touch') lifted()
          }}
        >
          <MenuButtonContext.Provider value={{ open, menuId, button, toggle: () => change(!open) }}>
            {children}
          </MenuButtonContext.Provider>
        </div>
      </PopoverAnchor>
      <PopoverContent
        id={menuId}
        aria-label="Message actions"
        className="flex max-h-[75dvh] w-44 flex-col gap-1 overflow-y-auto p-1"
        align={owner ? 'end' : 'start'}
        // The finger that opened the menu is still down, or has only just lifted: the focus and click events the browser
        // makes up from it land outside the menu and must not close it.
        onInteractOutside={(e) => {
          // a press on the button itself: its click closes the menu
          if (armed.current || (e.target instanceof Node && button.current?.contains(e.target))) e.preventDefault()
          else leftByTap.current = true
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          if (replied.current) focusBox()
          else if (!leftByTap.current) button.current?.focus()
          replied.current = false
          leftByTap.current = false
        }}
      >
        <button
          type="button"
          data-testid="msg-copy"
          className="flex min-h-11 items-center rounded-button px-3 text-left hover:bg-surface-2"
          onClick={async () => {
            const ok = await copyReply(m)
            announceCopy(ok)
            setCopied(ok ? 'ok' : 'fail')
          }}
        >
          {copied === 'ok' ? 'Copied' : copied === 'fail' ? "Couldn't copy" : 'Copy'}
        </button>
        {m.attachments?.map((att) => (
          <CopyFile key={att.media_id} att={att} menu showName={(m.attachments?.length ?? 0) > 1} />
        ))}
        {tables.map((table, n) => (
          <button
            // biome-ignore lint/suspicious/noArrayIndexKey: the tables of one message, in the order they are drawn
            key={n}
            type="button"
            data-testid="msg-copy-table"
            className="flex min-h-11 items-center rounded-button px-3 text-left hover:bg-surface-2"
            onClick={async () => {
              const ok = await copyTable(table)
              announceCopy(ok)
              setTableSaid({ n, ok })
            }}
          >
            {tableSaid?.n === n
              ? tableSaid.ok
                ? 'Copied'
                : "Couldn't copy"
              : `Copy table${tables.length > 1 ? ` ${n + 1}` : ''}`}
          </button>
        ))}
        <button
          type="button"
          data-testid="msg-share"
          className="flex min-h-11 items-center rounded-button px-3 text-left hover:bg-surface-2"
          onClick={async () => {
            try {
              const r = await getPlatform().share({ text })
              // 'unsupported' is also what a cancelled share sheet returns (platform.ts): close without a word.
              if (r === 'copied') {
                announceCopy(true)
                setCopied('ok')
              } else setOpen(false)
            } catch {
              announceCopy(false)
              setCopied('fail')
            }
          }}
        >
          Share
        </button>
        <button
          type="button"
          data-testid="msg-reply"
          className="flex min-h-11 items-center rounded-button px-3 text-left hover:bg-surface-2"
          onClick={() => {
            setReplyTo(m.thread_id, { id: m.id, author: owner ? 'owner' : 'agent', excerpt: excerptOf(text, m.format) })
            replied.current = true
            setOpen(false)
          }}
        >
          Reply
        </button>
        {quote && !quotesAtSelection() && (
          <button
            type="button"
            data-testid="msg-quote-selection"
            className="flex min-h-11 items-center rounded-button px-3 text-left hover:bg-surface-2"
            onClick={() => {
              setReplyTo(m.thread_id, { id: m.id, author: owner ? 'owner' : 'agent', excerpt: quote })
              replied.current = true
              setOpen(false)
            }}
          >
            Quote selection
          </button>
        )}
        {onRewind && (
          <button
            type="button"
            className="flex min-h-11 items-center rounded-button px-3 text-left hover:bg-surface-2"
            onClick={() => {
              setOpen(false)
              button.current?.focus({ preventScroll: true })
              onRewind(m)
            }}
          >
            Rewind chat
          </button>
        )}
      </PopoverContent>
    </Popover>
  )
}

type MenuButton = { open: boolean; menuId: string; button: RefObject<HTMLButtonElement | null>; toggle: () => void }
const MenuButtonContext = createContext<MenuButton | null>(null)

/**
 * The "..." that opens the message menu: last in the row under the message, never over its text. Only inside MessageActions. Not
 * Radix's own trigger: beside an anchor that one is drawn, thrown away and drawn again as it appears, under every message of a thread.
 */
function MessageMenuButton() {
  const menu = useContext(MenuButtonContext)
  return (
    <button
      ref={menu?.button}
      type="button"
      data-testid="msg-actions"
      aria-label="Message actions"
      aria-haspopup="dialog"
      aria-expanded={menu?.open ?? false}
      aria-controls={menu?.open ? menu.menuId : undefined}
      data-state={menu?.open ? 'open' : 'closed'}
      onClick={menu?.toggle}
      className={cn(
        '-my-1 grid size-6 shrink-0 place-items-center rounded-pill font-sans text-sm text-text-2 hover:text-text',
        'pointer-coarse:my-0 pointer-coarse:size-[min(2.75rem,44px)]',
        REVEAL,
      )}
    >
      <span aria-hidden="true">⋯</span>
    </button>
  )
}

/** The line above a reply: what it answers. */
function QuotedParent({ m }: { m: MessageT }) {
  const parent = useTalos((s) =>
    m.reply_to ? ownValue(s.messages, m.thread_id)?.find((x) => x.id === m.reply_to) : undefined,
  )
  if (!m.reply_to) return null
  return (
    <p
      data-testid="msg-quote"
      data-find-skip=""
      className="m-0 mb-1 truncate border-l-2 border-line pl-2 text-sm text-text-2"
    >
      {parent?.text ? excerptOf(parent.text, parent.format) : 'An earlier message'}
    </p>
  )
}

/** Opens a cited file in the thread's Files screen; undefined where there is no router (the link then stays plain text). */
function useOpenFile(threadId: string): ((path: string, line?: number) => void) | undefined {
  const inRouter = useInRouterContext()
  // biome-ignore lint/correctness/useHookAtTopLevel: whether a router exists never changes for a mounted message
  const navigate = inRouter ? useNavigate() : null
  return navigate ? (path, line) => navigate(threadFilesPath(threadId, path, line)) : undefined
}

function WaitingFile({ file }: { file: File }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!file.type.startsWith('image/') || !URL.createObjectURL) return
    const src = URL.createObjectURL(file)
    setUrl(src)
    return () => URL.revokeObjectURL(src)
  }, [file])
  return url ? (
    <img
      src={url}
      alt={file.name}
      className="max-h-56 max-w-full rounded-button object-contain"
      onError={() => setUrl('')}
    />
  ) : (
    <span className="break-words text-sm">
      {file.name} · {formatBytes(file.size)}
    </span>
  )
}

function Body({ m, onOpenImage }: { m: MessageT; onOpenImage: (a: AttachmentRefT) => void }) {
  const waiting = useTalos((s) => s.waitingFiles?.[m.id])
  const attachments = m.attachments ?? []
  const pictures = m.author === 'agent' && attachments.length > 1 && attachments.every((a) => a.kind === 'image')
  const openFile = useOpenFile(m.thread_id)
  const known = m.author === 'agent' ? knownSummary(m) : null
  return (
    <>
      {known ? (
        <KnownSummary {...known} />
      ) : m.text ? (
        m.format === 'markdown' ? (
          <Markdown
            text={m.text}
            run={runContextOf(m)}
            onOpenFile={openFile}
            diagrams={m.author !== 'owner'}
            appLinks={m.author === 'agent'}
            readId={m.author === 'agent' ? m.id : undefined}
          />
        ) : m.author === 'owner' ? (
          <OwnerText text={m.text} threadId={m.thread_id} />
        ) : (
          <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{m.text}</p>
        )
      ) : null}
      {attachments.length > 0 && (
        <div className={cn('flex gap-2', pictures ? 'flex-wrap items-start' : 'flex-col', m.text && 'mt-2')}>
          {attachments.map((a) => (
            <NearView
              key={a.media_id}
              className={pictures ? 'flex w-28 max-w-full flex-col' : 'flex min-w-0 flex-col gap-2'}
            >
              {waiting?.[a.media_id] ? (
                <WaitingFile file={waiting[a.media_id]} />
              ) : (
                <AttachmentView att={a} message={m} onOpenImage={onOpenImage} />
              )}
            </NearView>
          ))}
        </div>
      )}
      {m.refs?.map((r) => (
        <SentNote key={`${r.root_id}/${r.path}`} note={r} />
      ))}
      {m.kind === 'voice_note' && (m.attachments ?? []).length === 0 && (
        <p className="m-0 text-sm text-text-2">Voice note (uploading…)</p>
      )}
      {m.page && <PageCard pageRef={m.page} threadId={m.thread_id} className={cn(m.text && 'mt-2')} />}
      {m.widget && <WidgetCard widgetRef={m.widget} threadId={m.thread_id} className={cn(m.text && 'mt-2')} />}
    </>
  )
}

/** A note from Memory that went with the message, by its title. */
function SentNote({ note }: { note: MessageRefT }) {
  return (
    <p className="m-0 mt-2 flex items-center gap-2 text-sm" data-testid="msg-note">
      <IconFile width={16} height={16} className="shrink-0" />
      <span className="min-w-0 truncate">{useNoteTitle(note)}</span>
    </p>
  )
}

/** The end of the setup interview: what the agent knows now, a row for each answer. */
function KnownSummary({ lead, rows }: { lead: string; rows: Array<[string, string]> }) {
  return (
    <>
      <p className="m-0">{lead}</p>
      <dl className="mt-3 mb-1 rounded-card border border-line bg-surface px-4">
        {rows.map(([label, value]) => (
          <div key={label} className="border-b border-line/60 py-3 last:border-0">
            <dt className="text-sm text-text-2">{label}</dt>
            <dd className="m-0 [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
    </>
  )
}

/** The row under a message: time, Copy, Listen and the menu. LiveReplyRow holds its room with an unseen one. */
export function UnderRow({ m, actionable }: { m: MessageT; actionable: boolean }) {
  const owner = m.author === 'owner'
  const hasVoice = (m.attachments ?? []).some((a) => a.kind === 'voice_note')
  return (
    <div
      data-find-skip=""
      className={cn('mt-1 flex flex-wrap items-center gap-1 font-mono text-xs text-text-2', owner && 'justify-end')}
    >
      {hasVoice && m.attachments?.[0]?.duration_ms ? (
        <span className="sr-only">{formatDuration(m.attachments?.[0]?.duration_ms ?? 0)}</span>
      ) : null}
      {owner && m.via === 'voice' && <span>Spoken ·</span>}
      <time dateTime={m.created_at}>{clockTime(m.created_at)}</time>
      {owner && <Receipt m={m} />}
      {actionable ? <CopyButton m={m} /> : null}
      {/* The play button: an agent's own words only (never a shared page, an app view or a message the owner wrote). It
          shares the row so time, Copy, Listen and the menu are one 44 px row; its status text is full width and
          wraps below. */}
      {!owner && actionable ? <SpeakButton m={m} /> : null}
      {actionable ? <MessageMenuButton /> : null}
    </div>
  )
}

/**
 * One row of the timeline. Memoized: a new message, receipt or card elsewhere in the thread re-renders only the row it
 * changed, because every prop is stable per row (Timeline.tsx hands it the same message object, a shared callback, and an
 * empty list for the cards and inbox rows it does not show). Anything this row reads must come in through a prop or a store
 * selector, never from a closure the parent rebuilds. (Idea: T3 Code MessagesTimeline row memoization, MIT.)
 */
export const MessageView = memo(function MessageView({
  message: m,
  cards,
  inbox,
  onOpenImage,
  onOpenItem,
  choicesOpen,
  onRewind,
  repeat,
  answerer,
}: {
  message: MessageT
  cards: CardT[]
  inbox: InboxItemT[]
  onOpenImage: (a: AttachmentRefT) => void
  onOpenItem: (i: InboxItemT) => void
  /** The agent's answer buttons show under this message (a question the owner has not answered: `answerableChoicesIds`). */
  choicesOpen?: boolean
  onRewind?: ((m: MessageT) => void) | undefined
  /** A burst of identical notices drawn as this one row: how many there were. */
  repeat?: number | undefined
  /** Who answers this thread, when it is not the owner's own agent (threadAgent.ts). */
  answerer?: string | undefined
}) {
  const own = useAgentName()
  const agent = answerer ?? own
  const threadName = useTalos((s) => s.threads.find((t) => t.id === m.thread_id)?.name ?? m.thread_id)

  // MCP Apps (bridge-minted only). A view row whose `app` did not parse degrades to a plain notice, never a crash.
  if (m.kind === 'app') return <AppRow m={m} />
  if (m.author === 'app') {
    return <AppEchoRow message={m} />
  }
  if (m.kind === 'card' && m.card_id) {
    const card = cards.find((c) => c.id === m.card_id)
    if (card) return <TimelineCard card={card} threadName={threadName} />
    // The card is not in this device's store (it expired while the device was away, or it was decided before this device
    // held it). The history row still has its heading, so show that, as a past item with no buttons, never an empty row.
    if (!m.text) return null
    const [title, ...rest] = m.text.split('\n')
    return (
      <div className="px-4 py-1" data-testid="msg-card-past" data-msg-id={m.id}>
        <div className="rounded-card border border-line px-3 py-2 text-sm">
          <p className="m-0 font-semibold">{title}</p>
          {rest.length > 0 && <p className="m-0 mt-1 whitespace-pre-wrap text-text-2">{rest.join('\n')}</p>}
          <p className="m-0 mt-1 text-xs text-text-2">This card is not open on this device.</p>
        </div>
      </div>
    )
  }
  if (m.kind === 'event' || m.author === 'hook') {
    const item = m.event_id ? inbox.find((i) => i.id === m.event_id) : undefined
    return (
      // the row swipes sideways itself (done / snooze), so the screen-edge swipe keeps out of it
      <div className="px-4 py-1" data-no-edge-swipe="">
        {item ? (
          <EventRow item={item} onOpen={onOpenItem} />
        ) : (
          <p className="m-0 rounded-card border border-line px-3 py-2 text-sm text-text-2">{m.text}</p>
        )}
      </div>
    )
  }
  if (m.kind === 'call_record') {
    return (
      <div className="px-4 py-2 text-center text-sm text-text-2">
        <IconMic width={14} height={14} className="mr-1 inline align-text-bottom" />
        Voice call · {m.call ? Math.max(1, Math.round(m.call.duration_s / 60)) : 0} min
        {m.call && m.call.delegations > 0 ? ` · ${m.call.delegations} handed to ${agent}` : ''}
      </div>
    )
  }
  if (m.author === 'system' && m.heartbeat) {
    // Text from outside (an issue title, a subject) is quoted under a label the app fixes itself, so it cannot pass as a Talos
    // notice, and a body that mentions a security check does not get the worried mascot. Newlines are kept.
    return (
      <div role="status" className="px-4 py-2 text-sm text-text-2" data-testid="msg-heartbeat" data-msg-id={m.id}>
        <p className="m-0 font-mono text-xs font-semibold" data-testid="heartbeat-label">
          Heartbeat
        </p>
        <blockquote className="m-0 mt-1 border-l-2 border-line pl-3 whitespace-pre-wrap" data-testid="heartbeat-body">
          {m.text}
        </blockquote>
      </div>
    )
  }
  // the stored label also names the part of Talos that wrote it, which is nothing to the reader
  const handoffLabel = m.handoff?.label.replace(/ \(the bridge\)(?=$|:)/, '') ?? ''
  if (m.author === 'system' && m.handoff?.other_thread_id) {
    return (
      <Link
        to={`/t/${encodeURIComponent(m.handoff.other_thread_id)}`}
        className="flex min-h-11 min-w-0 items-center gap-2 rounded-button px-4 text-sm text-text-2 hover:bg-surface"
        data-testid="msg-handoff"
        data-msg-id={m.id}
        title={m.text}
      >
        <span className="truncate font-semibold text-text underline underline-offset-2">{handoffLabel}</span>
        <span className="min-w-0 flex-1 truncate">{m.text}</span>
        <IconArrowUpRight className="size-4 shrink-0" aria-hidden="true" />
      </Link>
    )
  }
  if (m.author === 'system' && m.handoff) {
    // The label is data the bridge set, drawn apart from the body, so the body cannot pass itself off as a label or as a
    // bridge notice (and a body that mentions a security check does not get the worried mascot).
    const { type } = m.handoff
    const label = handoffLabel
    const route = label.endsWith(`: ${type}`) ? label.slice(0, -(type.length + 2)) : label
    const [sender, recipient] = route.split(' → ')
    const note = (
      <>
        <p className="m-0 font-mono text-xs font-semibold" data-testid="handoff-label">
          {label}
        </p>
        <blockquote className="m-0 mt-1 border-l-2 border-line pl-3 whitespace-pre-wrap" data-testid="handoff-body">
          {m.text}
        </blockquote>
      </>
    )
    return sender && recipient ? (
      <details className="px-4 py-1 text-sm text-text-2" data-testid="msg-handoff" data-msg-id={m.id}>
        <summary className="cursor-pointer py-2">
          {sender} handed a note to {recipient}
        </summary>
        {note}
      </details>
    ) : (
      <div role="status" className="px-4 py-2 text-sm text-text-2" data-testid="msg-handoff" data-msg-id={m.id}>
        {note}
      </div>
    )
  }
  const context = m.author === 'system' ? readContextText(m.text ?? '') : undefined
  if (context) return <ContextCard r={context} id={m.id} />
  if (m.author === 'system' && m.text?.startsWith(QUESTION_LINE)) return <QuestionLine message={m} text={m.text} />
  if (m.author === 'system') {
    const failed = /security check/i.test(m.text ?? '')
    // the way back from a changed setting is the notice's last line: behind a tap
    const [, before, undo] = /^([\s\S]+)\nTo undo: ([^\n]+)$/.exec(m.text ?? '') ?? []
    const said = before ?? m.text
    return (
      <div role="status" className="px-4 py-2 text-center text-sm text-text-2">
        <div className="flex items-center justify-center gap-2">
          {failed && <Mascot state="worried" size={24} name={agent} decorative animate={false} />}
          <span className={cn('min-w-0', said?.includes('\n') && 'whitespace-pre-line text-left')}>{said}</span>
          {repeat !== undefined && repeat > 1 && (
            <span data-testid="notice-repeat" className="font-semibold">
              ×{repeat}
            </span>
          )}
        </div>
        {undo && (
          <details data-testid="notice-undo">
            <summary className="cursor-pointer py-2">Undo</summary>
            Tell your agent, or change it in Settings: {undo}
          </details>
        )}
        <QuietLines messageId={m.id} />
        {m.actions && m.actions.length > 0 && <SystemRowActions actions={m.actions} />}
      </div>
    )
  }
  // A share through a token (an iOS Shortcut) is NOT the owner speaking: the sender cannot sign, so the note is data too.
  // It renders left, as "Shared via {label}", with the note inside the shared-content box.
  if (m.via === 'share') {
    const source = `Shared via ${m.share_label ?? 'a share link'}`
    return (
      <article className="flex justify-start px-4 py-1" data-testid="msg-share" data-msg-id={m.id} aria-label={source}>
        <div className="w-full min-w-0 max-w-[85%] md:max-w-[75%]">
          <SharedContentBox content={m.share_content ?? {}} note={m.text} source={source} />
          {(m.attachments ?? []).length > 0 && (
            <div className="mt-2 flex flex-col gap-2">
              <Body m={{ ...m, text: undefined }} onOpenImage={onOpenImage} />
            </div>
          )}
          <time className="mt-1 block font-mono text-xs text-text-2" dateTime={m.created_at}>
            {clockTime(m.created_at)}
          </time>
        </div>
      </article>
    )
  }
  const owner = m.author === 'owner'
  const parts = pageParts(m)
  const actionable = Boolean(parts?.length) || (Boolean(m.text) && !m.share_content)
  const bubble = (
    <div
      className={cn(
        'min-w-0',
        owner
          ? 'figure-ground rounded-bubble rounded-br-md px-3.5 py-2.5 [@media(pointer:coarse)]:pb-0'
          : 'w-full text-text',
      )}
    >
      {m.kind === 'voice_turn' && (
        <IconMic width={14} height={14} className="mr-1 inline align-text-bottom text-text-2" />
      )}
      <QuotedParent m={m} />
      <Body m={m} onOpenImage={onOpenImage} />
      {m.share_content && Object.keys(m.share_content).length > 0 && (
        <div className={cn((m.text || (m.attachments ?? []).length > 0) && 'mt-2')}>
          {parts && parts.length > 0 ? (
            <details className="text-sm">
              <summary className="cursor-pointer break-words">
                {parts.map((a) => a.name.replace(/\.png$/, '')).join(', ')}
              </summary>
              <SharedContentBox content={m.share_content} source="Shared page" />
            </details>
          ) : (
            <SharedContentBox content={m.share_content} source="Shared page" />
          )}
        </div>
      )}
      <UnderRow m={m} actionable={actionable} />
      {owner && (
        <div className="contents" data-find-skip="">
          <SendState m={m} />
        </div>
      )}
    </div>
  )
  return (
    <article
      className={cn('flex px-4 py-1', owner ? 'justify-end' : 'justify-start')}
      data-testid={owner ? 'msg-owner' : 'msg-agent'}
      data-msg-id={m.id}
      aria-label={owner ? 'You' : agent}
    >
      <div className={cn('min-w-0', owner ? 'max-w-[85%] md:max-w-[75%]' : 'w-full')}>
        {actionable ? (
          <MessageActions m={m} owner={owner} onRewind={onRewind}>
            {bubble}
          </MessageActions>
        ) : (
          bubble
        )}
        {choicesOpen && !owner && <ChoiceButtons m={m} />}
      </div>
    </article>
  )
})

/** The timeline row for an app view: the agent's caption (markdown) above the card. */
function AppRow({ m }: { m: MessageT }) {
  const view = m.app
  return (
    <article className="px-4 py-1" data-testid="msg-app" data-msg-id={m.id}>
      {m.text ? (
        <div className="mb-2">
          {m.format === 'markdown' ? (
            <Markdown text={m.text} appLinks={m.author === 'agent'} />
          ) : (
            <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{m.text}</p>
          )}
        </div>
      ) : null}
      {view ? (
        <AppViewCard view={view} />
      ) : (
        <p data-testid="app-unreadable" className="m-0 rounded-card border border-line px-3 py-2 text-sm text-text-2">
          This app can't be shown here. Update Talos to see it.
        </p>
      )}
      <time className="mt-1 block font-mono text-xs text-text-2" dateTime={m.created_at}>
        {clockTime(m.created_at)}
      </time>
    </article>
  )
}

/**
 * A card answered here moves up the thread once the answer is confirmed. As the browser's scroll anchor it would take the
 * view, and the cards still waiting, with it, so it is no anchor from the tap until this long after the move. Every other
 * card stays one: they keep the place of an owner who is reading back.
 */
const ANSWER_SETTLE_MS = 1000

export function TimelineCard({
  card,
  threadName,
  highlighted,
}: {
  card: CardT
  threadName: string
  /** Opened from a push or /card/:id: a permission card opens its approval sheet by itself. */
  highlighted?: boolean
}) {
  const [answering, setAnswering] = useState(false)
  const settled = card.state !== 'pending'
  useEffect(() => {
    if (!answering || !settled) return
    const t = setTimeout(() => setAnswering(false), ANSWER_SETTLE_MS)
    return () => clearTimeout(t)
  }, [answering, settled])
  return (
    <div
      id={`card-${card.id}`}
      className={cn('enter-up scroll-mt-2 px-4 py-2', answering && '[overflow-anchor:none]')}
      data-answering={answering || undefined}
      data-testid="timeline-card"
    >
      <CardView
        card={card}
        threadName={threadName}
        ownThread
        inline
        onAnswering={setAnswering}
        {...(highlighted ? { highlighted } : {})}
      />
    </div>
  )
}
