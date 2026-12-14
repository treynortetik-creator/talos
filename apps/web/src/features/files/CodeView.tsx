import { useEffect, useRef, useState } from 'react'
import { getWrapDefault } from '../../lib/wrapPref.ts'

// A text file with line numbers: the numbers are not part of the text (a copy takes the code only). Long lines scroll
// sideways in the box, or wrap when the device default or the Wrap button says so; either way a line keeps its one number.
// A cited line (a file link in a reply) is marked and scrolled into view.
export function CodeView({ text, line: cited }: { text: string; line?: number }) {
  const [wrap, setWrap] = useState(getWrapDefault)
  const mark = useRef<HTMLTableRowElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the cited line changes
  useEffect(() => mark.current?.scrollIntoView?.({ block: 'center' }), [cited, text.length > 0])
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop() // a final newline ends the last line, it is not one more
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
              <td className={`px-3 align-top text-text ${wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}`}>
                {line}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
