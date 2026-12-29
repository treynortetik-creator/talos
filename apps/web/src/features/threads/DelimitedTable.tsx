import { useRef } from 'react'
import { TableCopyButtons } from './TableCopy.tsx'

/** The table a .csv or .tsv reads as, in a reply card and under Files. */
export function DelimitedTable({ rows }: { rows: string[][] }) {
  const box = useRef<HTMLDivElement>(null)
  const [head = [], ...body] = rows
  return (
    <div ref={box} className="max-h-80 overflow-auto bg-surface">
      <TableCopyButtons box={box} />
      <table className="w-max min-w-full border-collapse text-left text-sm text-text" data-testid="text-table">
        <thead>
          <tr>
            {head.map((h, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional
              <th key={i} className="whitespace-pre border-b border-line bg-surface-2 px-3 py-1 font-semibold">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((r, y) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional
            <tr key={y}>
              {r.map((c, x) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional
                <td key={x} className="whitespace-pre border-b border-line px-3 py-1">
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
