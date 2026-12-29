// One note: its name, when it changed, its text through lib/markdown's rules (raw HTML is text, `.html` is shown as source), and
// under it the notes it is linked to, the first five and then all. A long note loads its next part when the end scrolls into view.
import { type MemoryLinkT, splitNote } from '@talos-app/protocol'
import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { useHostWords } from '../../lib/hostWords.ts'
import { getPlatform } from '../../lib/platform.ts'
import { IconChevron } from '../../ui/icons.tsx'
import { Button } from '../../ui/index.ts'
import { EditDocument, useDocumentReload } from '../files/DocumentEditor.tsx'
import { AskAboutNote, DocumentSelection } from './AskAboutNote.tsx'
import { errorWords, MEMORY_TEXT } from './memoryText.ts'
import { changedLine, type Note, type Notes } from './notes.ts'
import { linkPlan, renderNote, withoutHelpFiles } from './noteText.ts'

type Loaded = {
  text: string
  mime: string
  mtime: string
  sha256: string
  size: number
  nextOffset: number | null
  links: MemoryLinkT[]
}
const LINKS_FIRST = 5

export function NoteView({
  rootId,
  path,
  notes,
  onOpen,
}: {
  rootId: string
  path: string
  notes: Notes
  onOpen: (rootId: string, path: string) => void
}) {
  const mem = useTalosClient().memory
  const { offline } = useHostWords()
  const [note, setNote] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [changed, setChanged] = useState(false)
  const [every, setEvery] = useState(false)
  const gen = useRef(0)
  const article = useRef<HTMLElement>(null)
  const sentinel = useRef<HTMLDivElement | null>(null)

  const load = useCallback(async () => {
    if (!mem) return
    const g = ++gen.current
    setNote(null)
    setError(null)
    setChanged(false)
    try {
      const r = await mem.read(rootId, path, 0)
      if (g === gen.current) setNote({ ...r, links: r.links ?? [] })
    } catch (e) {
      if (g === gen.current) setError(errorWords(e instanceof TalosClientError ? e.code : undefined, offline))
    }
  }, [mem, rootId, path, offline])
  useEffect(() => {
    void load()
  }, [load])

  const { notice, onReload } = useDocumentReload(path, load)
  const loadMore = useCallback(async () => {
    if (!mem || !note || note.nextOffset === null || more) return
    setMore(true)
    const g = gen.current
    try {
      const r = await mem.read(rootId, path, note.nextOffset)
      if (g !== gen.current) return
      if (r.sha256 !== note.sha256) setChanged(true)
      else setNote((n) => (n ? { ...n, text: n.text + r.text, nextOffset: r.nextOffset } : n))
    } catch (e) {
      if (g === gen.current) setError(errorWords(e instanceof TalosClientError ? e.code : undefined, offline))
    } finally {
      setMore(false)
    }
  }, [mem, note, more, rootId, path, offline])
  useEffect(() => {
    const el = sentinel.current
    if (!el || note?.nextOffset == null || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void loadMore()
    })
    io.observe(el)
    return () => io.disconnect()
  }, [note?.nextOffset, loadMore])

  const known = notes.all.find((n) => n.root === rootId && n.path === path)
  // a note written since the list was asked for still opens from a search: its own first heading names it
  const heading = /^\s*#[ \t]+(.+?)[ \t]*(?:\r?\n|$)/.exec(note ? splitNote(note.text).body : '')
  const name =
    (known?.group === 'days' ? known.name : heading?.[1]) ??
    known?.name ??
    (path.split('/').pop() as string).replace(/\.[^.]+$/, '')
  const html = useMemo(() => {
    if (note?.mime !== 'text/markdown') return null
    const plan = linkPlan(note.text, note.links, path, note.nextOffset === null)
    // the name stands above already, so the text does not say it again
    const body = splitNote(note.text).body.replace(/^\s*#[ \t]+.+?[ \t]*(?:\r?\n|$)/, '')
    const nameOf = (r: string, p: string) => notes.all.find((n) => n.root === r && n.path === p)?.name
    return renderNote(withoutHelpFiles(body), note.links, plan, nameOf)
  }, [note, path, notes])

  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const a = (e.target as HTMLElement).closest('a')
    if (!a) return
    e.preventDefault()
    const idx = a.getAttribute('data-mem-link')
    if (idx !== null) {
      const l = note?.links[Number(idx)]
      if (l?.root_id && l.path) onOpen(l.root_id, l.path)
      return
    }
    const href = a.getAttribute('href')
    if (href) getPlatform().openExternal(href)
  }

  if (error)
    return (
      <div className="flex flex-col items-start gap-2 p-4 md:p-5" data-testid="memory-note-error">
        <p role="status" className="m-0 text-text-2">
          {error}
        </p>
        <Button variant="outline" onClick={() => void load()}>
          {MEMORY_TEXT.again}
        </Button>
      </div>
    )
  const linked = (known?.links ?? []).map((i) => notes.all[i] as Note)
  return (
    <article ref={article} className="min-w-0 max-w-[44rem] p-4 text-base md:p-5" data-testid="memory-note">
      <h2 className="m-0 font-display text-2xl font-semibold [overflow-wrap:anywhere]">{name}</h2>
      {notice}
      {!note ? (
        <p role="status" className="m-0 mt-1 text-sm text-text-2">
          {MEMORY_TEXT.loading}
        </p>
      ) : (
        <>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-text-2">
            {changedLine(Date.parse(note.mtime))}
            {(note.nextOffset !== null || note.size === new TextEncoder().encode(note.text).length) && (
              <EditDocument target={{ root_id: rootId, path }} part={note} onReload={onReload} />
            )}
          </div>
          <DocumentSelection listRef={article} />
          <AskAboutNote name={name} memory={{ kind: 'memory', root_id: rootId, path, sha256: note.sha256 }} />
          {html !== null ? (
            // biome-ignore lint/a11y/noStaticElementInteractions: delegated handler; the links inside stay focusable and activatable
            // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard activation of a link fires click, which this intercepts
            <div
              className="prose-talos mt-3"
              data-testid="memory-body"
              data-ask-document={path}
              data-ask-format="rendered"
              onClick={onClick}
              // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized by DOMPurify in renderNote; the link slots are ours
              dangerouslySetInnerHTML={{ __html: html }}
            />
          ) : (
            // plain text and .html are shown as source, never rendered
            <pre
              className="m-0 mt-3 whitespace-pre-wrap font-[inherit] [overflow-wrap:anywhere]"
              data-testid="memory-body"
              data-ask-document={path}
            >
              {note.text}
            </pre>
          )}
          {changed && (
            <p role="status" className="m-0 text-sm text-text-2">
              {MEMORY_TEXT.changedNow}{' '}
              <button type="button" className="min-h-11 text-accent-text underline" onClick={() => void load()}>
                {MEMORY_TEXT.reload}
              </button>
            </p>
          )}
          {note.nextOffset === null && note.size > new TextEncoder().encode(note.text).length && (
            <p className="m-0 mt-3 text-sm text-text-2">{MEMORY_TEXT.start}</p>
          )}
          {note.nextOffset !== null && !changed && (
            <div ref={sentinel}>
              <Button variant="ghost" onClick={() => void loadMore()} disabled={more}>
                {more ? MEMORY_TEXT.loading : MEMORY_TEXT.more}
              </Button>
            </div>
          )}
          {linked.length > 0 && (
            <section aria-label={MEMORY_TEXT.linked} className="mt-4 border-t border-line pt-3">
              <div className="flex justify-between pb-1 text-sm">
                <h3 className="m-0 text-sm font-semibold">{MEMORY_TEXT.linked}</h3>
                <span className="text-text-2">{linked.length}</span>
              </div>
              <ul className="m-0 list-none p-0">
                {(every ? linked : linked.slice(0, LINKS_FIRST)).map((n) => (
                  <li key={n.i}>
                    <button
                      type="button"
                      className="flex min-h-10 w-full items-center justify-between gap-3 text-left pointer-coarse:min-h-11"
                      onClick={() => onOpen(n.root, n.path)}
                    >
                      <span className="min-w-0 truncate text-accent-text underline underline-offset-2">{n.name}</span>
                      <IconChevron width={16} height={16} className="shrink-0 text-text-2" />
                    </button>
                  </li>
                ))}
              </ul>
              {!every && linked.length > LINKS_FIRST && (
                <button
                  type="button"
                  className="flex min-h-10 items-center text-text-2 hover:text-text pointer-coarse:min-h-11"
                  onClick={() => setEvery(true)}
                >
                  {MEMORY_TEXT.showAll(linked.length)}
                </button>
              )}
            </section>
          )}
        </>
      )}
    </article>
  )
}
