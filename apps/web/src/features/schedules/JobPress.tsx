// Run now, Pause and Resume of a job that runs a command. Only the window of the Mac the agent runs on has them: the Mac app takes the
// person's own press on the marked button and does it there (ProtectedInputScript.swift, ScheduledJobPress). Nothing is sent from here.
import type { ScheduleT } from '@talos-app/protocol'
import { useEffect, useRef } from 'react'
import { getShell } from '../../lib/native/shell.ts'
import { Button, type ButtonProps } from '../../ui/index.ts'

export const commandHere = (s: Pick<ScheduleT, 'kind'>): boolean =>
  s.kind === 'command' && getShell()?.features?.includes('schedule-jobs') === true

export function JobPress({
  act,
  id,
  onPress,
  ...button
}: Omit<ButtonProps, 'id'> & {
  act: 'run' | 'again' | 'pause' | 'resume'
  id: string
  /** The Mac app took the press; `done` says whether it worked, also when this button is gone by then. */
  onPress: (done: Promise<boolean>) => void
}) {
  const ref = useRef<HTMLButtonElement>(null)
  const latest = useRef(onPress)
  latest.current = onPress
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const taken = () =>
      latest.current(
        new Promise((end) => {
          el.addEventListener('talos-job-done', () => end(true), { once: true })
          el.addEventListener('talos-job-failed', () => end(false), { once: true })
        }),
      )
    el.addEventListener('talos-job-taken', taken)
    return () => el.removeEventListener('talos-job-taken', taken)
  }, [])
  return <Button {...button} ref={ref} data-talos-setting={`schedule_job:${act}:${id}`} data-talos-protected="" />
}
