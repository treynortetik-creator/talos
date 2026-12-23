// Loads the palette where it may open. A phone never does, so its search code stays out of what a phone downloads to start.
import { type ComponentProps, type ComponentType, useEffect, useState } from 'react'
import { useMediaQuery } from '../settings/useMedia.ts'
import { paletteAllowed } from './allowed.ts'
import type { Palette } from './Palette.tsx'
import { usePalette } from './store.ts'

type Props = ComponentProps<typeof Palette>

export function PaletteHost(props: Props) {
  const [Loaded, setLoaded] = useState<ComponentType<Props> | null>(null)
  const finePointer = useMediaQuery('(any-pointer: fine)')
  const mode = usePalette((s) => s.mode)
  // Loaded with the app, not at the first Cmd+K. A load that failed is tried again when the palette is next asked for.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a mouse plugged in and an opening are what ask for it
  useEffect(() => {
    if (Loaded || !paletteAllowed()) return
    import('./Palette.tsx').then(
      (m) => setLoaded(() => m.Palette),
      () => {},
    )
  }, [Loaded, finePointer, mode])
  return Loaded ? <Loaded {...props} /> : null
}
