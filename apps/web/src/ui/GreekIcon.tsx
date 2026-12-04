// One black-figure icon on its tile, in the tile colour the owner chose (Settings > Appearance > Icon tiles). Decorative: the
// label is the text next to it. Eager, since the nav is on screen at once.
import type { GreekTile } from '@talos-app/protocol'
import { cn } from './cn.ts'
import { greekSrc, useIconTile } from './greekIcons.ts'

export function GreekIcon({
  name,
  size = 20,
  className,
  loading = 'eager',
  tile: tileOverride,
}: {
  name: string
  size?: number
  className?: string
  loading?: 'eager' | 'lazy'
  /** Draw this tile whatever the setting says (the setting's own swatches). */
  tile?: GreekTile
}) {
  const setting = useIconTile()
  const tile = tileOverride ?? setting
  const { src, srcSet, sizes } = greekSrc(name, tile, size)
  return (
    <img
      src={src}
      srcSet={srcSet}
      sizes={sizes}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      loading={loading}
      decoding="async"
      draggable={false}
      data-greek={name}
      data-tile={tile}
      className={cn('inline-block shrink-0 object-contain', className)}
    />
  )
}
