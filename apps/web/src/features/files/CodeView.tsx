import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { getWrapDefault } from '../../lib/wrapPref.ts'

// A text file with line numbers: the numbers are not part of the text (a copy takes the code only). Long lines scroll
// sideways in the box, or wrap when the device default or the Wrap button says so; either way a line keeps its one number.
// A cited line (a file link in a reply) is marked and scrolled into view.
//
// A file of WINDOW_FROM lines or more is shown through a window: only the lines in (and just around) the visible part are
// on the page, each in a row of fixed height, so a long log costs the same as a short one. Such a file does not wrap (a
// wrapped line would have no fixed height); it scrolls sideways. Lines keep their real numbers wherever you scroll.
export const WINDOW_FROM = 1000
const ROW = 20
const SPARE = 30
const FALLBACK_HEIGHT = 600

function splitLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop() // a final newline ends the last line, it is not one more
  return lines
}

export function CodeView({ text, line: cited, path }: { text: string; line?: number; path?: string }) {
  const lines = splitLines(text)
  // When Show more carries the same text over the threshold, the window opens at the lines the owner was reading, not at line 1.
  const before = useRef({ text: '', lines: 0 })
  const anchor =
    before.current.lines > 0 && before.current.lines < WINDOW_FROM && text.startsWith(before.current.text)
      ? before.current.lines
      : undefined
  useEffect(() => {
    before.current = { text, lines: lines.length }
  })
  return (
    <div data-ask-document={path} data-ask-format="numbered">
      {lines.length >= WINDOW_FROM ? (
        <WindowedCode lines={lines} cited={cited} anchor={anchor} />
      ) : (
        <PlainCode lines={lines} cited={cited} />
      )}
    </div>
  )
}

function WindowedCode({ lines, cited, anchor }: { lines: string[]; cited?: number; anchor?: number }) {
  const box = useRef<HTMLElement>(null)
  // A row is one line tall, and a line is as tall as the text size makes it (leading-5 scales with the root size): measured, 20px until then.
  const [row, setRow] = useState(ROW)
  const jumpTo = cited && cited <= lines.length ? cited : anchor
  const [top, setTop] = useState(() => (jumpTo ? Math.max(0, (jumpTo - 1) * ROW - 200) : 0))
  const [height, setHeight] = useState(FALLBACK_HEIGHT)
  // a later chunk can bring the cited line in after the window is up: jump when its row first exists too
  const shown = !!cited && cited <= lines.length
  // biome-ignore lint/correctness/useExhaustiveDependencies: jump when the cited line, or its row's presence, changes
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measured = Number.parseFloat(window.getComputedStyle(el).lineHeight)
    const r = measured > 0 ? measured : ROW
    setRow(r)
    if (jumpTo) {
      el.scrollTop = Math.max(0, (jumpTo - 1) * r - 200)
      setTop(el.scrollTop) // the window follows the jump even when no scroll event comes
    }
    if (el.clientHeight) setHeight(el.clientHeight)
  }, [cited, shown])
  const first = Math.max(0, Math.floor(top / row) - SPARE)
  const last = Math.min(lines.length, Math.ceil((top + height) / row) + SPARE)
  const width = `${String(lines.length).length + 1}ch`
  const rows = []
  for (let i = first; i < last; i++) {
    const hit = cited === i + 1
    rows.push(
      <div
        key={i}
        data-testid={hit ? 'cited-line' : undefined}
        aria-current={hit ? 'location' : undefined}
        style={{ top: i * row, height: row, lineHeight: `${row}px` }}
        className={`absolute left-0 flex min-w-full ${hit ? 'bg-accent/20' : ''}`}
      >
        <span
          data-testid="line-no"
          aria-hidden="true"
          style={{ minWidth: width, width }}
          className="sticky left-0 select-none border-r border-line bg-bg px-2 text-right text-text-3"
        >
          {i + 1}
        </span>
        <span data-ask-line={i + 1} className="whitespace-pre px-3 text-text">
          {lines[i]}
        </span>
      </div>,
    )
  }
  return (
    <div
      data-testid="code-view"
      style={{ fontFamily: 'var(--code-font, var(--font-mono))', fontSize: 'var(--code-size, 12px)' }}
      className="rounded-button border border-line bg-bg leading-5"
    >
      <p data-testid="window-note" className="border-b border-line px-3 py-2 text-xs text-text-2">
        Long file: Wrap is off, and only the lines near the screen are on the page, so find in page and select all reach
        those lines only.
      </p>
      <section
        ref={box}
        data-testid="code-scroll"
        aria-label="File text"
        onScroll={(e) => {
          setTop(e.currentTarget.scrollTop)
          if (e.currentTarget.clientHeight) setHeight(e.currentTarget.clientHeight)
        }}
        className="max-h-[70vh] min-h-40 overflow-auto"
        style={{ height: Math.min(lines.length * row, 720) }}
      >
        <div className="relative" style={{ height: lines.length * row }}>
          {rows}
        </div>
      </section>
    </div>
  )
}

function PlainCode({ lines, cited }: { lines: string[]; cited?: number }) {
  const [wrap, setWrap] = useState(getWrapDefault)
  const mark = useRef<HTMLTableRowElement>(null)
  // scroll when the cited line changes, and when its row first exists (a later chunk can bring it in)
  const shown = cited !== undefined && cited >= 1 && cited <= lines.length
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the cited line or its row's presence changes
  useEffect(() => mark.current?.scrollIntoView?.({ block: 'center' }), [cited, shown])
  const width = `${String(lines.length).length + 1}ch`
  return (
    <div
      data-testid="code-view"
      style={{ fontFamily: 'var(--code-font, var(--font-mono))', fontSize: 'var(--code-size, 12px)' }}
      className="overflow-x-auto rounded-button border border-line bg-bg leading-5"
    >
      <div className="flex justify-end border-b border-line px-1">
        <button
          type="button"
          aria-pressed={wrap}
          onClick={() => setWrap((w) => !w)}
          className="min-h-11 min-w-11 px-2 text-xs text-text-2"
        >
          Wrap
        </button>
      </div>
      <table className={wrap ? 'w-full table-fixed border-collapse' : 'border-collapse'}>
        <tbody>
          {lines.map((line, i) => (
            <tr
              // biome-ignore lint/suspicious/noArrayIndexKey: a line's place in the file is what it is
              key={i}
              ref={cited === i + 1 ? mark : undefined}
              data-testid={cited === i + 1 ? 'cited-line' : undefined}
              aria-current={cited === i + 1 ? 'location' : undefined}
              className={cited === i + 1 ? 'bg-accent/20' : undefined}
            >
              <td
                data-testid="line-no"
                aria-hidden="true"
                style={{ minWidth: width, width }}
                className="select-none border-r border-line px-2 text-right align-top text-text-3"
              >
                {i + 1}
              </td>
              <td
                data-ask-line={i + 1}
                className={`px-3 align-top text-text ${wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}`}
              >
                {line}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
