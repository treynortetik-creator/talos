// The Schedules empty and error states (docs/SCHEDULES.md S5.6). Each one says what is wrong and what to do.
import type { ScheduleSnapshotT } from '@talos-app/protocol'
import { useState } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { Button } from '../../ui/index.ts'
import { Mascot, type MascotState } from '../../ui/Mascot.tsx'
import { ShowDetails } from '../../ui/ShowDetails.tsx'
import { COPY, fill, needsNewerServer, OLD_SERVER_JOB } from './constants.ts'
import type { EmptyKind } from './logic.ts'
import { Ticks } from './shared.tsx'
import { refreshSchedules } from './sync.ts'

/** What the empty page offers, and the message a tap writes in the box. Nothing is set up until the owner sends it. */
const EXAMPLES = [
  { title: "What's on today", when: 'Every morning at 7', text: "Every morning at 7, tell me what's on today." },
  {
    title: 'What got done this week',
    when: 'Fridays at 4',
    text: 'Every Friday at 4 in the afternoon, tell me what got done this week.',
  },
  {
    title: 'Remind me to pay rent',
    when: 'The 1st of each month',
    text: 'On the 1st of each month, remind me to pay rent.',
  },
]
const SOMETHING_ELSE = 'Set up a scheduled job: '
/** Tapping one after another leaves only the last in the box. */
export const EXAMPLE_TEXTS: readonly string[] = [...EXAMPLES.map((x) => x.text), SOMETHING_ELSE]

export function EmptyState({
  kind,
  agent,
  snapshot,
  onTell,
}: {
  kind: Exclude<EmptyKind, null>
  agent: string
  snapshot: ScheduleSnapshotT | null
  /** Opens the message box with this text in it; the owner sends it. */
  onTell: (text: string) => void
}) {
  const client = useTalosClient()
  const host = useHost()
  const [busy, setBusy] = useState(false)
  const retry = async () => {
    setBusy(true)
    await refreshSchedules(client)
    setBusy(false)
  }
  let mascot: MascotState = 'pleased'
  let title = ''
  let body: React.ReactNode = null
  let action: React.ReactNode = null
  switch (kind) {
    case 'not_installed':
      // Chronos comes with every Talos install (it is in the Talos folder), so this state means the install did not finish.
      title = placeWords(fill(COPY.noScheduler, { agent }), host)
      // a Mac has no install command to run, and no menu item that finishes an install: say so, with the way to report it
      body = <p className="text-sm text-text-2">{placeWords(COPY.schedulerNotFinished, host)}</p>
      break
    case 'old_chronos': {
      title = COPY.oldChronos
      body = <p className="text-sm text-text-2">{placeWords(COPY.schedulerOld, host)}</p>
      break
    }
    case 'update_mac':
      title = placeWords(COPY.bridgeOld, host)
      mascot = 'worried'
      break
    case 'update_relay':
      title = 'Update your Talos server to use Schedules.'
      mascot = 'worried'
      break
    case 'update_app':
      title = COPY.updateApp
      mascot = 'worried'
      body = (
        <p className="text-sm text-text-2">
          {placeWords('Your Mac speaks a newer version of Schedules than this app does.', host)}
        </p>
      )
      action = (
        <Button variant="outline" onClick={() => location.reload()}>
          Reload the app
        </Button>
      )
      break
    case 'off':
      title = COPY.turnedOff
      body = (
        <div className="text-sm text-text-2">
          <p>
            <Ticks
              text={`${placeWords('Remove that setting on your Mac and restart', host)} ${agent} to turn them back on.`}
            />
          </p>
          <ShowDetails>
            <code>TALOS_APP_SCHEDULER=off</code>
          </ShowDetails>
        </div>
      )
      break
    case 'no_jobs':
      title = COPY.empty
      body = (
        <ul className="m-0 w-full list-none divide-y divide-line overflow-hidden rounded-card border border-line bg-surface p-0 text-left">
          {EXAMPLES.map((x) => (
            <li key={x.title}>
              <button
                type="button"
                onClick={() => onTell(x.text)}
                className="flex min-h-11 w-full flex-col px-4 py-2 text-left transition-colors duration-[var(--dur-1)] ease-talos hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
              >
                <span className="font-medium">{x.title}</span>
                <span className="text-sm text-text-2">{x.when}</span>
              </button>
            </li>
          ))}
        </ul>
      )
      action = (
        <Button variant="ghost" onClick={() => onTell(SOMETHING_ELSE)}>
          Something else
        </Button>
      )
      break
    case 'unreadable': {
      mascot = 'worried'
      const broken = snapshot?.unreadable.find((u) => !needsNewerServer(u.unreadable))
      const why = broken?.unreadable ?? snapshot?.health.issues.find((i) => i.code === 'registry_unreadable')?.text
      if (!why && snapshot?.unreadable.length) {
        title = OLD_SERVER_JOB
        break
      }
      title = "Talos can't read your scheduled jobs."
      body = (
        <div className="text-sm text-text-2">
          <p>Ask your agent to fix them.</p>
          {why ? (
            <ShowDetails>
              <code>{why}</code>
            </ShowDetails>
          ) : null}
        </div>
      )
      break
    }
    case 'no_answer':
      mascot = 'worried'
      title = COPY.noAnswer
      action = (
        <Button variant="outline" disabled={busy} onClick={retry}>
          Try again
        </Button>
      )
      break
    case 'mac_offline':
      mascot = 'worried'
      title = placeWords('Your Mac is offline.', host)
      body = <p className="text-sm text-text-2">{placeWords('Schedules show up here once your Mac is back.', host)}</p>
      break
    default:
      mascot = 'worried'
      title = "Couldn't load your schedules."
      action = (
        <Button variant="outline" disabled={busy} onClick={retry}>
          Try again
        </Button>
      )
  }
  return (
    <div
      data-testid={`empty-${kind}`}
      className="mx-auto flex max-w-[420px] flex-col items-center gap-4 px-6 py-10 text-center"
    >
      <Mascot state={mascot} size={96} name={agent} decorative />
      <h2 className="m-0 font-display text-xl font-semibold">
        <Ticks text={title} />
      </h2>
      {body}
      {action}
    </div>
  )
}
