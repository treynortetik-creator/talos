// A plain line glyph (a magnifying glass, a plus, an hourglass) on the icon set's tile, in the tile colour the owner chose. For the controls
// that must read at a glance: the owner could not tell the black-figure Search and New thread art apart from a bowl and a
// scroll. Decorative: the button carries the label. The tile matches the PNG tiles' shape (inset 3 %, corner 21 %).
import { cn } from './cn.ts'
import { TILE_FILL, TILE_INK, useIconTile } from './greekIcons.ts'
import { IconHourglass, IconPlus, IconSearch } from './icons.tsx'

const GLYPHS = { search: IconSearch, plus: IconPlus, hourglass: IconHourglass } as const
export type TileGlyphName = keyof typeof GLYPHS

export function TileGlyph({
  glyph,
  size = 20,
  className,
}: {
  glyph: TileGlyphName
  size?: number
  className?: string
}) {
  const tile = useIconTile()
  const Glyph = GLYPHS[glyph]
  const inner = Math.round(size * 0.94)
  return (
    <span
      aria-hidden="true"
      data-glyph={glyph}
      data-tile={tile}
      className={cn('inline-grid shrink-0 place-items-center', className)}
      style={{ width: size, height: size }}
    >
      <span
        className="grid place-items-center"
        style={{ width: inner, height: inner, borderRadius: size * 0.21, background: TILE_FILL[tile], color: TILE_INK }}
      >
        <Glyph width={Math.round(size * 0.72)} height={Math.round(size * 0.72)} strokeWidth={2.6} />
      </span>
    </span>
  )
}
