// "Add Nyx to agents": one row per agent (Main, then each live thread's own agent). A box asks the Mac, with the address on this
// screen, to add or take away Nyx's two read tools for that agent. The Mac says what each row is: off, pending (waiting for the Nyx
// sign-in or a restart), on (the session showed the tools connected), failed (with why), unavailable, or a thread that uses Main's
// session. Nothing here claims "on" that the Mac did not say.
import { NYX_AGENTS_FEATURE } from '@talos-app/protocol'
import { useCallback, useEffect, useId, useState } from 'react'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { getPlatform } from '../../lib/platform.ts'
import { type NyxAgentRow, useFeature } from '../../lib/v2Client.ts'
import { useWriteBlock } from '../settings/offline.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { ownSignInUrl } from './NyxSearch.tsx'
import { NYX_TEXT } from './nyxText.ts'

export type AgentRow = { id: string; name: string }

/** Main first, then every thread that is not archived, not the system inbox and not the thread Main already speaks in. */
export function agentRows(
  threads: ReadonlyArray<{ id: string; name: string; kind: string; archived?: boolean }>,
  defaultThread: string | undefined,
  agent: string,
): AgentRow[] {
  return [
    { id: 'main', name: agent },
    ...threads
      .filter((t) => !t.archived && t.kind !== 'system' && t.id !== defaultThread)
      .map((t) => ({ id: t.id, name: t.name })),
  ]
}

const failText = (e: unknown) =>
  e instanceof TalosClientError && e.code === 'mac_offline' ? NYX_TEXT.macOffline : NYX_TEXT.slow

/**
 * The line under the heading. A missing answer means an old Mac only when the Mac is there to give one: an offline Mac, or a
 * device that is not connected, says that instead, and a drop too short for any screen to mention keeps the usual line.
 */
function useIntro(listed: boolean): string {
  const block = useWriteBlock()
  const macThere = useTalos((s) => s.presence.bridge_online)
  if (listed) return NYX_TEXT.agentsIntro
  if (block === 'link') return NYX_TEXT.agentsNotConnected
  if (block === 'mac') return NYX_TEXT.agentsMacOffline
  return macThere ? NYX_TEXT.agentsOldMac : NYX_TEXT.agentsIntro
}

const known = (state: string | undefined) =>
  state && (state === 'uses_main' || state in NYX_TEXT.agentState) ? state : 'unavailable'

export function NyxAgents({ saved }: { saved: string }) {
  const threads = useTalos((s) => s.threads)
  const defaultThread = useTalos((s) => s.config?.default_thread)
  const client = useTalosClient()
  const agent = useAgentName()
  const listed = useFeature(NYX_AGENTS_FEATURE) === 'on' && client.nyxRead !== undefined
  const introText = useIntro(listed)
  const heading = useId()
  const intro = useId()
  const [rows, setRows] = useState<Map<string, NyxAgentRow>>(new Map())
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [signIn, setSignIn] = useState<string | null>(null)
  const nyx = listed ? client.nyxRead : undefined

  const take = useCallback((agents: NyxAgentRow[] | undefined) => {
    if (agents) setRows(new Map(agents.map((a) => [a.id, a])))
  }, [])
  const check = useCallback(async () => {
    try {
      const r = await nyx?.agents()
      setNote(r && r.state !== 'ok' ? NYX_TEXT.slow : null)
      take(r?.agents)
    } catch (e) {
      setNote(failText(e))
    }
  }, [nyx, take])
  useEffect(() => {
    void check()
  }, [check])

  const toggle = async (id: string, on: boolean) => {
    if (!nyx || busy) return
    setBusy(id)
    setNote(null)
    try {
      const r = await (on ? nyx.agentAdd(id, saved) : nyx.agentRemove(id, saved))
      if (r.state !== 'ok') setNote(NYX_TEXT.slow)
      take(r.agents)
      const url = on ? ownSignInUrl(saved, r.url) : null
      if (url) {
        getPlatform().openExternal(url)
        setSignIn(url)
      } else if (!on) setNote(NYX_TEXT.agentRemoved)
    } catch (e) {
      setNote(failText(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <section aria-labelledby={heading} className="flex flex-col gap-2" data-testid="nyx-agents">
      <h2 id={heading} className="m-0 text-base font-semibold">
        {NYX_TEXT.agentsTitle}
      </h2>
      <p id={intro} className="m-0 text-sm text-text-2" data-testid="nyx-agents-intro">
        {introText}
      </p>
      {note && (
        <p role="status" className="m-0 text-sm text-text-2" data-testid="nyx-agents-note">
          {note}
        </p>
      )}
      {signIn && (
        <a href={signIn} target="_blank" rel="noopener noreferrer" className="text-sm text-accent-text underline">
          {NYX_TEXT.agentsSignIn}
        </a>
      )}
      <ul className="m-0 flex list-none flex-col p-0">
        {agentRows(threads, defaultThread, agent).map((a) => {
          const row = rows.get(a.id)
          const state = listed ? known(row?.state ?? 'off') : 'unavailable'
          const why = id(a.id)
          const wanted = state === 'pending' || state === 'on' || state === 'failed'
          // what the Mac last said is the reason for the state it gave then, not for being away now
          const text = !listed ? '' : (row?.why ?? (state === 'on' && row?.tools ? row.tools.join(', ') : ''))
          return (
            <li key={a.id} className="border-b border-line/60 last:border-b-0">
              <label className="flex min-h-11 items-center gap-3">
                <input
                  type="checkbox"
                  checked={wanted}
                  disabled={!listed || state === 'unavailable' || state === 'uses_main'}
                  aria-describedby={`${why} ${intro}`}
                  data-testid={`nyx-agent-${a.id}`}
                  className="size-5"
                  onChange={(e) => void toggle(a.id, e.target.checked)}
                />
                {/* the state has its own line at every width: beside the name, a long one squeezes the name away */}
                <span className="flex min-w-0 flex-1 flex-col py-1">
                  <span className="min-w-0 truncate">{a.name}</span>
                  <span id={why} className={state === 'failed' ? 'text-sm text-danger' : 'text-sm text-text-2'}>
                    {state === 'uses_main' ? NYX_TEXT.usesMain(agent) : NYX_TEXT.agentState[state]}
                    {text && `: ${text}`}
                  </span>
                </span>
              </label>
            </li>
          )
        })}
      </ul>
      {listed && (
        <button type="button" className="self-start text-sm text-accent-text underline" onClick={() => void check()}>
          {NYX_TEXT.agentsCheck}
        </button>
      )}
    </section>
  )
}

const id = (agent: string) => `nyx-agent-state-${agent}`
