// Thread icons (docs/THREADS.md). A chosen glyph or the black-figure art for the thread; a chosen colour fills a roundel
// behind it in black ink. `framed` sets the icon in a cream roundel when uncoloured, for black grounds (the sidebar
// frieze) where black ink would vanish. Unframed art gets the same disc in the dark look only (the --thread-art tokens).
// Decorative: the thread name is always next to it.
import { cn } from './cn.ts'
import { GreekIcon } from './GreekIcon.tsx'
import { INK, resolveThreadIcon, threadColorHex } from './threadIcons.ts'

export function ThreadIcon({
  id,
  icon,
  color,
  size = 24,
  className,
  framed,
}: {
  id: string
  icon?: string | undefined
  color?: string | undefined
  size?: number
  className?: string
  framed?: boolean
}) {
  const r = resolveThreadIcon(id, icon)
  // a black-figure tile is its own picture: no roundel, no ink, and it follows the tile setting
  if (r.kind === 'greek') {
    const ring = threadColorHex(color)
    const tile = <GreekIcon name={r.name} size={size} className={ring ? undefined : className} />
    if (!ring) return tile
    // the thread's colour stays visible as a thin ring around the tile (a shadow: it takes no room and nothing shifts)
    return (
      <span
        aria-hidden="true"
        data-thread-color={color}
        data-greek-ring=""
        style={{ width: size, height: size, boxShadow: `0 0 0 2px ${ring}` }}
        className={cn('inline-block shrink-0 rounded-[22%]', className)}
      >
        {tile}
      </span>
    )
  }
  const fill = threadColorHex(color)
  const roundel = framed || fill !== undefined || r.kind === 'glyph'
  const inner = roundel ? Math.round(size * (r.kind === 'glyph' ? 0.58 : 0.72)) : size
  const px = inner * 2 <= 64 ? 64 : 128
  const ink = fill !== undefined || framed
  const glyph =
    r.kind === 'glyph' ? (
      <r.icon.C
        aria-hidden="true"
        width={inner}
        height={inner}
        strokeWidth={2.1}
        color={ink ? INK : 'currentColor'}
        className="shrink-0"
      />
    ) : (
      <img
        src={`/brand/thread-icons/${r.name}-${px}.png`}
        alt=""
        aria-hidden="true"
        width={inner}
        height={inner}
        draggable={false}
        style={roundel ? undefined : { width: 'var(--thread-art-size)', height: 'var(--thread-art-size)' }}
        className="inline-block shrink-0 object-contain"
      />
    )
  if (!roundel)
    return (
      <span
        aria-hidden="true"
        style={{
          width: size,
          height: size,
          background: 'var(--thread-art-disc)',
          boxShadow: 'inset 0 0 0 1.5px var(--thread-art-line)',
        }}
        className={cn('inline-grid shrink-0 place-items-center rounded-pill', className)}
      >
        {glyph}
      </span>
    )
  return (
    <span
      aria-hidden="true"
      data-thread-color={fill ? color : undefined}
      style={{ width: size, height: size, ...(fill ? { backgroundColor: fill } : {}) }}
      className={cn(
        'inline-grid shrink-0 place-items-center rounded-pill',
        fill || framed
          ? 'bg-[var(--talos-cream)] shadow-[inset_0_0_0_1.5px_var(--talos-black)]'
          : 'bg-surface-2 text-text shadow-[inset_0_0_0_1px_var(--line)]',
        className,
      )}
    >
      {glyph}
    </span>
  )
}
