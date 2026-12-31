// `/t/inbox`: Priority / Other tabs, swipe Done / Snooze, item sheet, composer. Hook text is plain text throughout.
import { type InboxItemT, withoutMentions } from '@talos-app/protocol'
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react'
import type { NavigateFunction } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { isPlainReason } from '../../lib/plainReason.ts'
import { getPlatform } from '../../lib/platform.ts'
import {
  Button,
  Input,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '../../ui/index.ts'
import { CardView } from '../cards/CardView.tsx'
import { awaitsOwner } from '../cards/logic.ts'
import { NavScope } from '../cards/nav.tsx'
import { useRelayNow } from '../cards/util.ts'
import { prefillComposer } from '../composer/composerStore.ts'
import type { NoProps } from '../contracts.ts'
import { showThread } from '../threads/showThread.ts'
import { DoneList } from './DoneList.tsx'
import { EventRow, sourceLabel } from './EventRow.tsx'
import {
  expiringNotice,
  FULL_NOTICE,
  type InboxTab,
  openLinkLabel,
  safeHref,
  TRUNCATED_NOTICE,
  tabCounts,
  tabItems,
  unreadableNotice,
} from './logic.ts'
import { SnoozeUntil } from './SnoozeUntil.tsx'
import { untilWords } from './snoozeTimes.ts'
import { offerUndo } from './undo.tsx'

export function InboxScreen(_props: NoProps) {
  return <NavScope>{(navigate) => <InboxScreenInner navigate={navigate} />}</NavScope>
}

const DOUBLE_TAP_MS = 500

type InboxLoad =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'loaded'; unreadable: number; full: boolean; expiring?: Record<InboxTab, number> | undefined }

function InboxScreenInner({ navigate }: { navigate: NavigateFunction }) {
  const client = useTalosClient()
  const items = useTalos((s) => s.inbox)
  const offsets = useTalos((s) => s.inboxCountOffsets)
  const truncated = useTalos((s) => s.inboxTruncated)
  const cards = useTalos((s) => s.cards)
  const threads = useTalos((s) => s.threads)
  const config = useTalos((s) => s.config)
  const agent = config?.agent.name ?? 'Talos'
  const tz = config?.timezone ?? 'UTC'
  const [request, setRequest] = useState<{ tab: InboxTab | 'done' }>({ tab: 'priority' })
  const { tab } = request
  const [openId, setOpenId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [load, setLoad] = useState<InboxLoad>({ status: 'loading' })
  const unreadable = load.status === 'loaded' ? load.unreadable : 0

  const otherTab = tab === 'priority' ? 'other' : 'priority'
  const elsewhere = load.status === 'loaded' ? (load.expiring?.[otherTab] ?? 0) : 0
  const expiring = tab === 'done' ? null : expiringNotice(items, tab, elsewhere)

  const loadTab = (tab: InboxTab | 'done') => {
    setLoad({ status: 'loading' })
    setRequest({ tab })
  }

  useEffect(() => {
    if (request.tab === 'done') return // the Done view loads itself
    let active = true
    // The real client refreshes the rows, counts and truncation flag. The fake answers from memory.
    void client.api.inbox(request.tab).then(
      (r) => {
        if (!active) return
        setLoad({ status: 'loaded', unreadable: r.unreadable ?? 0, full: r.full === true, expiring: r.expiring })
      },
      () => {
        if (active) setLoad({ status: 'failed' })
      },
    )
    return () => {
      active = false
    }
  }, [client, request])

  const counts = useMemo(() => tabCounts(items, offsets), [items, offsets])
  // An item finished elsewhere while its sheet is open closes the sheet, so Done/Undo can't act on it.
  const found = items.find((i) => i.id === openId) ?? null
  const open = found?.state === 'done' ? null : found
  const related = open?.card_id ? cards.find((c) => c.id === open.card_id) : undefined
  // While the card waits, its own button is the filled one: Done files the item away with the reply still unsent.
  const now = useRelayNow()
  const cardWaits = related !== undefined && awaitsOwner(related, now)
  const href = safeHref(open?.url)

  // A double tap on a row lands its second tap on the sheet's backdrop; that tap must not dismiss the sheet it just opened.
  const openedAt = useRef(0)
  const choose = (id: string) => {
    openedAt.current = Date.now()
    setOpenId(id)
    const it = items.find((i) => i.id === id)
    if (it?.state === 'new') void client.updateInbox(id, { state: 'read', ifState: 'new' })
  }

  const snooze = (item: InboxItemT, until: number) => {
    void client.updateInbox(item.id, { state: 'snoozed', snoozeUntil: new Date(until).toISOString() })
    offerUndo(item, 'snoozed', untilWords(until, Date.now(), tz))
  }

  const [askError, setAskError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false) // synchronous guard: state lags a double click
  const send = async (e: FormEvent) => {
    e.preventDefault()
    const text = draft.trim()
    if (!text || sendingRef.current) return
    sendingRef.current = true
    setSending(true)
    setAskError(null)
    // Cleared only once the message is taken: one the app refuses (too long) keeps its words and says why.
    try {
      await client.sendMessage({ threadId: 'inbox', text })
      setDraft((cur) => (cur.trim() === text ? '' : cur))
    } catch (err) {
      setAskError(
        err instanceof Error && isPlainReason(err.message)
          ? err.message
          : 'Couldn’t confirm delivery. Check the chat before sending again.',
      )
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const list = (t: InboxTab) => {
    const rows = tabItems(items, t)
    if (rows.length === 0) {
      if (load.status === 'failed') return null
      if (load.status === 'loading') return <p className="py-12 text-center text-text-2">Loading…</p>
      return (
        <p className="py-12 text-center text-text-2" data-testid="inbox-empty">
          Nothing new. Mail and messages that need you show up here.
        </p>
      )
    }
    return (
      <ul
        className="incised mt-3 overflow-hidden rounded-card bg-surface p-1"
        aria-label={t === 'priority' ? 'Priority' : 'Other'}
      >
        {rows.map((it) => (
          <EventRow key={it.id} item={it} onOpen={(i) => choose(i.id)} />
        ))}
      </ul>
    )
  }

  return (
    <>
      <section aria-label="Inbox" className="mx-auto flex w-full max-w-3xl flex-col gap-3 p-4">
        {truncated && tab !== 'done' ? (
          <p role="status" className="rounded-card border border-warn p-3 text-sm text-warn">
            {TRUNCATED_NOTICE}
          </p>
        ) : null}
        {load.status === 'loaded' && load.full ? (
          <p role="status" className="rounded-card border border-warn p-3 text-sm text-warn">
            {FULL_NOTICE}
          </p>
        ) : null}
        {expiring ? (
          <p
            role="status"
            data-testid="inbox-expiring"
            className="rounded-card border border-warn p-3 text-sm text-warn"
          >
            {expiring}
          </p>
        ) : null}
        {load.status === 'failed' ? (
          <div role="alert" className="flex items-center gap-3 rounded-card border border-warn p-3 text-sm text-warn">
            <span className="flex-1">Couldn't load your inbox.</span>
            <Button variant="outline" onClick={() => loadTab(tab)}>
              Try again
            </Button>
          </div>
        ) : null}
        {unreadable > 0 ? (
          <p
            role="status"
            data-testid="inbox-unreadable"
            className="rounded-card border border-warn p-3 text-sm text-warn"
          >
            {unreadableNotice(unreadable)}
          </p>
        ) : null}
        <Tabs value={tab} onValueChange={(v) => loadTab(v as InboxTab | 'done')}>
          <TabsList aria-label="Inbox">
            <TabsTrigger value="priority">Priority ({counts.priority})</TabsTrigger>
            <TabsTrigger value="other">Other ({counts.other})</TabsTrigger>
            <TabsTrigger value="done">Done</TabsTrigger>
          </TabsList>
          <TabsContent value="priority">{list('priority')}</TabsContent>
          <TabsContent value="other">{list('other')}</TabsContent>
          <TabsContent value="done">
            <DoneList />
          </TabsContent>
        </Tabs>

        <form
          onSubmit={(e) => void send(e)}
          data-inbox-ask=""
          className="sticky bottom-0 flex flex-wrap gap-2 bg-bg py-2"
        >
          <Input
            aria-label={`Ask ${agent} about your inbox`}
            placeholder={`Ask ${agent} about your inbox`}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              setAskError(null)
            }}
          />
          <Button type="submit" disabled={draft.trim() === '' || sending}>
            Send
          </Button>
          {askError ? (
            <p role="alert" data-testid="inbox-ask-error" className="m-0 basis-full text-sm text-danger">
              {askError}
            </p>
          ) : null}
        </form>

        <Sheet open={open !== null} onOpenChange={(o) => !o && setOpenId(null)}>
          {open ? (
            <SheetContent
              aria-describedby={undefined}
              onInteractOutside={(e) => {
                if (Date.now() - openedAt.current < DOUBLE_TAP_MS) e.preventDefault()
              }}
            >
              <SheetTitle className="text-lg font-medium text-text [overflow-wrap:anywhere]">{open.title}</SheetTitle>
              <SheetDescription className="mt-1 text-sm text-text-2">
                {sourceLabel(open)} · {open.actor.name ?? open.actor.email ?? 'unknown sender'}
              </SheetDescription>
              <p className="mt-3 whitespace-pre-wrap break-words text-text" data-testid="item-summary">
                {open.agent_summary ?? open.summary}
              </p>
              {href ? (
                <a
                  className="mt-2 inline-block min-h-11 text-accent-text underline [overflow-wrap:anywhere]"
                  href={href}
                  rel="noopener noreferrer"
                  onClick={(e) => {
                    e.preventDefault()
                    getPlatform().openExternal(href)
                  }}
                >
                  {openLinkLabel(href)} ↗
                </a>
              ) : null}
              {related ? (
                <div className="mt-3">
                  <CardView
                    card={related}
                    threadName={threads.find((t) => t.id === related.thread_id)?.name ?? related.thread_id}
                  />
                </div>
              ) : null}
              <div className="mt-4 flex flex-wrap gap-2">
                <SheetClose asChild>
                  <Button
                    variant={cardWaits ? 'outline' : 'primary'}
                    onClick={() => {
                      void client.updateInbox(open.id, { state: 'done' })
                      offerUndo(open, 'done')
                    }}
                  >
                    Done
                  </Button>
                </SheetClose>
                <SnoozeUntil
                  inbox
                  onPick={(until) => {
                    snooze(open, until)
                    setOpenId(null)
                  }}
                />
                <SheetClose asChild>
                  <Button
                    variant="outline"
                    onClick={() => {
                      const target = config?.default_thread ?? 'general'
                      prefillComposer(target, `re: ${withoutMentions(open.title)}`, 'append')
                      showThread(navigate, target)
                    }}
                  >
                    Ask {agent}
                  </Button>
                </SheetClose>
              </div>
            </SheetContent>
          ) : null}
        </Sheet>
      </section>
    </>
  )
}
