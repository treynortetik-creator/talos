// Why the remote terminal cannot be used now: the one check behind its cards and behind the play button on a command.
import { TERM_SHELL_FEATURE, TERM_TYPE_FEATURE, TERM_VIEW_FEATURE } from '@talos-app/protocol'
import { useTalos } from '../../../lib/client.ts'

export type Unavailable = 'unpinned' | 'relayNeedsUpdate' | 'macAway' | 'needsUpdate'

export function useWhyUnavailable(kind: 'view' | 'type' | 'shell'): Unavailable | null {
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const feature = kind === 'shell' ? TERM_SHELL_FEATURE : kind === 'type' ? TERM_TYPE_FEATURE : TERM_VIEW_FEATURE
  const macHas = useTalos((s) => s.presence.features?.includes(feature) === true)
  const known = useTalos((s) => s.presence.features !== undefined)
  const relayHas = useTalos((s) => s.relayFeatures.includes(feature))
  const pinned = useTalos((s) => s.devicePinned)
  const readySeq = useTalos((s) => s.readySeq ?? 0)
  if (!pinned) return 'unpinned'
  if (readySeq > 0 && !relayHas) return 'relayNeedsUpdate'
  if (!macOnline) return 'macAway'
  if (known && !macHas) return 'needsUpdate'
  return null
}
