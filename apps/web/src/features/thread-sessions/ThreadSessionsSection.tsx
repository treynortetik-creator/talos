// Settings → Thread sessions (docs/OPTION-C.md 9.2, 9.4): the master switch (on until the owner turns it off; each thread's own
// switch stays off) and one row per thread that has its own session, parked ones included.
import {
  type AgentConfigT,
  applyMergePatch,
  DedicatedConfigStrict,
  dedicatedPatchIssue,
  dedicatedSettings,
  SWITCH_NAMES,
  THREAD_TERMINAL_UNAVAILABLE,
  threadSessionsAllowed,
  trustOn,
} from '@talos-app/protocol'
import { useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import type { Said } from '../../lib/failure.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Input, Switch } from '../../ui/index.ts'
import { Link } from '../../ui/link.tsx'
import type { SettingsSectionProps } from '../contracts.ts'
import { patchFailure } from '../threads/manage/useThreadPatch.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { useThreadSessionsSupported, useWorkersStatus, workerLine } from './store.ts'

export function WorkerLimits({ readOnly }: SettingsSectionProps) {
  const status = useWorkersStatus()
  return status ? <Limits readOnly={readOnly} /> : null
}

export function ThreadSessionsSection({ readOnly }: SettingsSectionProps) {
  const host = useHost()
  const agent = useAgentName()
  const client = useTalosClient()
  const config = useTalos((s) => s.config)
  const threads = useTalos((s) => s.threads)
  const status = useWorkersStatus()
  const supported = useThreadSessionsSupported(status)
  const [err, setErr] = useState<Said | null>(null)
  // written: what runs (the Mac reads a missing switch as off). Shown: on until the owner turns it off, where the Mac can run
  // thread sessions; elsewhere only what is written, so an older Mac is never shown a switch it would not honour
  const written = config ? dedicatedSettings(config).enabled : false
  const enabled = supported && config ? threadSessionsAllowed(config) : written
  const toggle = async (v: boolean) => {
    setErr(null)
    try {
      await client.patchConfig({ dedicated: { enabled: v } })
    } catch (e) {
      setErr(patchFailure(e))
    }
  }
  const g = status?.governor
  // With trust mode on, the "limits are close" band only warns; sessions still start until the park-all mark
  const warnOnly = g?.state === 'paused' && config !== undefined && trustOn(config)
  const paused = g?.state === 'paused' || g?.state === 'park_all'
  return (
    <section aria-labelledby="thread-sessions-h" className="flex flex-col gap-3" data-testid="thread-sessions">
      <h2 id="thread-sessions-h" className="m-0 font-display text-xl font-semibold">
        Thread agents
      </h2>
      {!status && (
        <p className="m-0 text-text-2">{placeWords('Your Mac needs a newer Talos for thread agents.', host)}</p>
      )}
      {/* turning it off is never refused, so the switch stays reachable on a Mac that no longer reports a status */}
      {(status || enabled) && (
        <div className="flex min-h-11 items-center justify-between gap-3">
          <label htmlFor="thread-sessions-on" className="text-sm font-medium">
            {SWITCH_NAMES.dedicated}
          </label>
          <Switch
            id="thread-sessions-on"
            checked={enabled}
            disabled={readOnly || (!supported && !enabled)}
            onCheckedChange={(v) => void toggle(v)}
          />
        </div>
      )}
      {/* under the switch it is about: at the end of the section it was below the limits and the thread list */}
      {err && <FailureNote said={err} className="m-0 text-sm text-danger" />}
      {status && (
        <>
          <p className="m-0 text-sm text-text-2">
            {status.sdk_only
              ? `${THREAD_TERMINAL_UNAVAILABLE}, so thread agents only run in the background.`
              : supported
                ? `Then turn on Its own agent in a thread’s settings. Everything else stays with ${agent}.`
                : `Your Mac app isn’t running thread agents. ${agent} answers every thread.`}
          </p>
          {paused && (
            <p className="m-0 text-sm" role="status" data-testid="thread-sessions-paused">
              {warnOnly
                ? 'Limits are close: thread agents still start, but may run out sooner'
                : 'Saving limits: thread agents paused'}
              {g?.resets_at
                ? `${warnOnly ? ', until' : ' until'} ${new Date(g.resets_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
                : ''}
              {warnOnly ? '.' : `. ${agent} keeps answering.`}
            </p>
          )}
          {status.threads.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1 p-0" data-testid="thread-session-rows">
              {status.threads.map((w) => {
                const t = threads.find((x) => x.id === w.thread_id)
                return (
                  <li key={w.thread_id} className="flex min-h-11 items-center justify-between gap-2 text-sm">
                    <Link data-mask to={`/t/${w.thread_id}`} className="font-medium">
                      {t?.name ?? w.thread_id}
                    </Link>
                    <span className="text-text-2">{workerLine(w, host, agent)}</span>
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
    </section>
  )
}

const MAX_LIVE_LABEL = 'Agents running at once'

/**
 * The worker cap (`dedicated.max_live`). It saves at once. The value is checked here with the same schema and rule the Mac uses
 * (DedicatedConfigStrict, dedicatedPatchIssue) before anything is sent, and whatever the Mac still refuses shows in its own
 * words with the box back on the saved number.
 */
function Limits({ readOnly }: { readOnly: boolean }) {
  const client = useTalosClient()
  const config = useTalos((s) => s.config)
  const [typed, setTyped] = useState<string>()
  const [err, setErr] = useState<Said | null>(null)
  if (!config) return null
  const cur = dedicatedSettings(config)

  const send = async (patch: Record<string, unknown>) => {
    setErr(null)
    const after = applyMergePatch(config, patch) as AgentConfigT
    const shape = DedicatedConfigStrict.safeParse(after.dedicated)
    if (!shape.success) return setErr('That value is out of range.')
    const issue = dedicatedPatchIssue(config, after)
    if (issue) return setErr(issue)
    try {
      await client.patchConfig(patch)
    } catch (e) {
      setErr(patchFailure(e))
    }
  }
  const commit = async () => {
    if (typed === undefined) return
    const n = Number(typed)
    if (typed.trim() === '' || !Number.isInteger(n) || n < 1 || n > 6) {
      setErr(`${MAX_LIVE_LABEL}: use a whole number from 1 to 6.`)
      return setTyped(undefined)
    }
    if (n !== cur.max_live) await send({ dedicated: { max_live: n } })
    setTyped(undefined)
  }
  return (
    <div className="flex flex-col gap-2" data-testid="session-limits">
      <h2 className="m-0 font-display text-xl font-semibold">Thread agent limit</h2>
      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor="agents-at-once">{MAX_LIVE_LABEL}</label>
        <Input
          id="agents-at-once"
          type="number"
          inputMode="numeric"
          min={1}
          max={6}
          disabled={readOnly}
          value={typed ?? String(cur.max_live)}
          onChange={(e) => setTyped(e.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void commit()
          }}
        />
        <span className="text-xs text-text-2">From 1 to 6. More use more of your plan.</span>
        {err && <FailureNote said={err} className="m-0 text-sm text-danger" data-testid="limits-error" />}
      </div>
    </div>
  )
}
