import { PHONE_QUERY, useMediaQuery } from '../features/settings/useMedia.ts'
import { detectShell } from '../lib/native/detect.ts'
import { cn } from './cn.ts'
import { lazyPage } from './lazyPanel.tsx'
import { type MascotState, statePose } from './mascotClips.ts'

export type { MascotState } from './mascotClips.ts'

// The crash screen draws a mascot too: a player that cannot be fetched leaves the still, never a second crash.
const Player = lazyPage<MascotProps>(
  () =>
    import('./MascotPlayer.tsx').then(
      (m) => m.default,
      () => Still,
    ),
  (p) => <Still {...p} />,
)

export const LABEL: Record<MascotState, string> = {
  sleeping: 'is sleeping',
  pleased: 'is ready',
  working: 'is working',
  beaming: 'is delighted',
  worried: 'is worried',
}

export type MascotProps = {
  state?: MascotState
  size?: number
  /** Agent name for the accessible label. */
  name?: string
  className?: string
  /** The state is already stated in words next to it. */
  decorative?: boolean
  /** false: always the still (banners, rows). */
  animate?: boolean
  /** false: never a seasonal look (the sidebar's Talos logo is the plain figure all year). */
  seasonal?: boolean
}

function Still({ state = 'pleased', size = 32, name = 'Talos', decorative, className }: MascotProps) {
  return (
    <span
      className={cn('mascot', size >= 64 && 'mascot-lg', `mascot-${state}`, className)}
      style={{ width: size, height: size }}
    >
      <img
        src={`/brand/mascot/talos-${statePose[state]}.png`}
        alt={decorative ? '' : `${name} ${LABEL[state]}`}
        width={size}
        height={size}
        draggable={false}
      />
    </span>
  )
}

/** The mascot lives only in the Mac app's window: not in a plain browser, and never on the phone or at phone width. */
export function Mascot(props: MascotProps) {
  const phone = useMediaQuery(PHONE_QUERY)
  if (phone || detectShell() !== 'desktop') return null
  return <Player {...props} />
}
