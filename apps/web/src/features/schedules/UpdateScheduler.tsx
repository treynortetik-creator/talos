// The one button for a scheduler that is behind this Talos, on Schedules and on Health. It sends the owner's signed
// `restart_scheduler`: the Mac updates a scheduler that is behind and loads it again, and answers with the reason when it can't.
import type { ScheduleSnapshotT } from '@talos-app/protocol'
import { useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import type { Said } from '../../lib/failure.ts'
import { useHost } from '../../lib/hostWords.ts'
import { Button } from '../../ui/index.ts'
import { refusal } from './shared.tsx'
import { refreshSchedules } from './sync.ts'

/** The issue that says the scheduler is behind. `version_unsupported` with any other state is a Chronos too old to use at all. */
export const behindIssueOf = (health: ScheduleSnapshotT['health'] | undefined) =>
  health && health.state !== 'unsupported' ? health.issues.find((i) => i.code === 'version_unsupported') : undefined

export function UpdateSchedulerButton({ onResult }: { onResult: (said: Said) => void }) {
  const client = useTalosClient()
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const host = useHost()
  const [busy, setBusy] = useState(false)
  const press = async () => {
    setBusy(true)
    try {
      await client.schedules.controlSchedule('restart_scheduler', null)
      onResult('Your scheduler was updated.')
    } catch (e) {
      onResult(refusal(e, host))
    } finally {
      setBusy(false)
      void refreshSchedules(client)
    }
  }
  return (
    <Button variant="outline" disabled={busy || !macOnline} onClick={press}>
      {busy ? 'Updating…' : 'Update scheduler'}
    </Button>
  )
}
