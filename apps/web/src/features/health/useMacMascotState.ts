import { useTalos } from '../../lib/client.ts'
import { useNowTick } from '../agents/useNowTick.ts'
import { presenceMacState } from './rows.ts'

export function useMacMascotState(working: boolean) {
  const presence = useTalos((s) => s.presence)
  const offline = presenceMacState(
    presence.bridge_online,
    presence.last_seen,
    useNowTick(false),
    presence.superseded === true,
  )
  if (offline) return offline === 'asleep' ? 'sleeping' : 'worried'
  return working ? 'working' : 'pleased'
}
