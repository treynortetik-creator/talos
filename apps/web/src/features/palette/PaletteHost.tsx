// Loads the palette where it may open. A phone never does, so its search code stays out of what a phone downloads to start.
import type { ComponentProps } from 'react'
import { lazyPanel, PartCover } from '../../ui/lazyPanel.tsx'
import { useMediaQuery } from '../settings/useMedia.ts'
import { paletteAllowed } from './allowed.ts'
import type { Palette } from './Palette.tsx'
import { usePalette } from './store.ts'

type Props = ComponentProps<typeof Palette>

const LatePalette = lazyPanel<Props & { open: boolean }>(async () => (await import('./Palette.tsx')).Palette, PartCover)

export function PaletteHost(props: Props) {
  useMediaQuery('(any-pointer: fine)') // a mouse plugged in later draws this again
  const open = usePalette((s) => s.mode !== null)
  const close = usePalette((s) => s.close)
  if (!paletteAllowed()) return null
  // Loaded with the app, not at the first Cmd+K. A load that failed says so only once the palette is asked for.
  return <LatePalette {...props} open={open} onClose={close} />
}
