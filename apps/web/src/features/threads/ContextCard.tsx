// The answer to `/context` as a card: how full the chat is, one bar of what fills it, the same rows as a list, and the biggest memory
// files behind a fold. Drawn by the row that shows system notices only when the notice's words read back completely
// (protocol context-words.ts); any other text, and an older page, shows the plain words. The numbers are the words' own, rounded.
import type { ContextPart, ContextReadout } from '@talos-app/protocol'
import { cn } from '../../ui/cn.ts'
import { IconChevron } from '../../ui/icons.tsx'

/** One family of the theme's accent, strong to pale in even steps, so the list's order is the bar's order. */
const shade = (i: number, n: number) =>
  `color-mix(in srgb, var(--accent) ${n < 2 ? 100 : Math.round(100 - (i * 58) / (n - 1))}%, var(--surface))`
const HATCH = 'repeating-linear-gradient(135deg, var(--text-2) 0 1px, transparent 1px 4px)'
const COL = 'w-14 shrink-0 text-right tabular-nums'
const PCT = 'w-16 shrink-0 text-right tabular-nums'

const words = (n: number) =>
  n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)
/** A very long file name gives up its middle, so its start and its ending (.md) both stay. */
const midCut = (n: string) => (n.length > 26 ? `${n.slice(0, 15)}…${n.slice(-10)}` : n)
const share = (p: ContextPart) => (p.percent === 0 ? 'under 1%' : `${p.percent}%`)

function Row({ part, swatch, quiet }: { part: ContextPart; swatch: React.CSSProperties; quiet?: boolean }) {
  return (
    <li className={cn('flex items-center gap-3 border-t border-line py-1 first:border-t-0', quiet && 'text-text-2')}>
      <span aria-hidden className="size-2.5 shrink-0 rounded-[2px]" style={swatch} />
      <span className="min-w-0 flex-1 truncate" title={part.name}>
        {part.name}
      </span>
      <span className={COL}>{words(part.tokens)}</span>
      <span className={cn(PCT, 'text-text-2')}>{share(part)}</span>
    </li>
  )
}

export function ContextCard({ r, id }: { r: ContextReadout; id: string }) {
  const segs = [
    ...r.used.map((p, i) => ({ p, style: { background: shade(i, r.used.length) } })),
    ...(r.kept ? [{ p: r.kept, style: { backgroundImage: HATCH } }] : []),
  ]
  const summary = `${r.percent}% full, ${words(r.total)} of ${words(r.window)} tokens: ${r.used
    .map((p) => `${p.name} ${words(p.tokens)}`)
    .join(', ')}`
  return (
    <article className="px-4 py-1" data-testid="context-card" data-msg-id={id}>
      <section
        aria-label="What fills this chat"
        className="w-full max-w-[28rem] rounded-card border border-line bg-surface p-4 text-sm text-text"
      >
        <div role="status" className="flex items-baseline gap-2">
          <span className="font-display text-3xl font-semibold leading-none tabular-nums">{r.percent}%</span>
          <span className="text-text-2">full</span>
          <span className="ml-auto text-xs text-text-2 tabular-nums">
            {words(r.total)} of {words(r.window)} tokens
          </span>
        </div>
        <div
          role="img"
          aria-label={summary}
          className="mt-3 flex h-3 gap-px overflow-hidden rounded-[3px] border border-line bg-surface-2"
        >
          {segs.map(({ p, style }) => (
            <span
              key={p.name}
              className="h-full flex-none"
              style={{ ...style, width: `${(p.tokens / r.window) * 100}%`, minWidth: 2 }}
            />
          ))}
        </div>
        <ul className="m-0 mt-3 list-none p-0">
          {r.used.map((p, i) => (
            <Row key={p.name} part={p} swatch={{ background: shade(i, r.used.length) }} />
          ))}
          {r.kept && <Row part={r.kept} swatch={{ backgroundImage: HATCH }} quiet />}
          {r.free && (
            <Row
              part={r.free}
              swatch={{ boxShadow: 'inset 0 0 0 1px var(--line)', background: 'var(--surface-2)' }}
              quiet
            />
          )}
        </ul>
        {r.files.length > 0 && (
          <details className="group mt-2 border-t border-line pt-2">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 text-text-2 [&::-webkit-details-marker]:hidden">
              <IconChevron className="-ml-1 size-4 transition-transform group-open:rotate-90" aria-hidden />
              Biggest memory files
            </summary>
            <ul className="m-0 mt-1 list-none p-0">
              {r.files.map((f) => (
                <li key={`${f.name} ${f.tokens}`} className="flex items-center gap-3 py-1">
                  <span className="flex min-w-0 flex-1" title={f.name}>
                    {/* a long path gives up its folders, never the file's own name */}
                    <span className="truncate text-text-2">
                      {f.name.includes('/') ? f.name.slice(0, f.name.lastIndexOf('/') + 1) : ''}
                    </span>
                    <span className="max-w-full shrink-0 truncate">
                      {midCut(f.name.slice(f.name.lastIndexOf('/') + 1))}
                    </span>
                  </span>
                  <span className={COL}>{words(f.tokens)}</span>
                  <span className={PCT} aria-hidden />
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
    </article>
  )
}
