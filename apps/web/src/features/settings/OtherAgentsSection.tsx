// Settings, Other agents: one card for each agent besides Claude that this Mac can sign in to. The Mac does the work (fetch the program, open
// the page, wait); the card shows where it is, asked again every two seconds while something goes on. In the Mac app's own window the page
// opens in that Mac's browser; everywhere else there is a link and a code. Google's page gives a code itself, to be brought back to the card.
import { AGENT_UNKNOWN_HERE } from '@talos-app/protocol'
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { macWords } from '../../lib/hostWords.ts'
import { getPlatform } from '../../lib/platform.ts'
import type { AgentSignInStatus } from '../../lib/v2Client.ts'
import { Button, Input } from '../../ui/index.ts'
import type { SettingsSectionProps } from '../contracts.ts'
import { macSettingsHere } from './thismac/available.ts'

const POLL_MS = 2000
/** The Mac is at work, or waits for the owner on the sign-in page. */
const WAITS = ['fetching', 'starting', 'browser', 'code', 'paste']

/** `site`: where the person gets the program themselves; a link wherever the Mac's words name it. `kept`: no card until a Mac says it has it. */
type Agent = { id: string; name: string; page: string; plan: string; data: string; site?: string; kept?: true }
const CHATGPT: Agent = {
  id: 'chatgpt',
  name: 'ChatGPT',
  page: 'the ChatGPT page',
  plan: 'Uses your ChatGPT plan.',
  data: 'What you write in a ChatGPT thread, and the files it opens there, go to OpenAI. Your settings in ChatGPT say what OpenAI may do with them.',
}
const GEMINI: Agent = {
  id: 'gemini',
  name: 'Gemini',
  site: 'antigravity.google',
  page: 'Google’s page',
  plan: 'Uses your Google account, free or paid.',
  data: 'What you write in a Gemini thread, and the files it opens there, go to Google. Google may use them to improve its products, and people there may read them. You can switch that off in Google’s Antigravity app, under Settings, Account, “Enable Telemetry”.',
}
const GROK: Agent = {
  id: 'grok',
  name: 'Grok',
  page: 'Grok’s page at cursor.com',
  plan: 'Uses your Grok or X plan.',
  data: 'What you write in a Grok thread, and the files it opens there, go to xAI.',
  kept: true,
}

const why = (e: unknown): string =>
  macWords(
    e instanceof TalosClientError && e.code === 'mac_offline'
      ? 'Your Mac is offline. Try again when it is back.'
      : 'Your Mac did not answer. Try again.',
  )

export function OtherAgentsSection(_: SettingsSectionProps) {
  return (
    <section aria-label="Other agents" className="flex flex-col gap-4">
      <div>
        <h2 className="m-0 mb-1 font-display text-xl font-semibold">Other agents</h2>
        <p className="m-0 text-text-2">Sign in to one, and you can choose it for a new thread.</p>
      </div>
      <div id="chatgpt" className="rounded-card">
        <AgentCard agent={CHATGPT} />
      </div>
      <div id="gemini" className="rounded-card">
        <AgentCard agent={GEMINI} />
      </div>
      <div id="grok" className="rounded-card empty:hidden">
        <AgentCard agent={GROK} />
      </div>
    </section>
  )
}

function Said({ text, site }: { text: string; site: string | undefined }) {
  const at = site ? text.indexOf(site) : -1
  if (!site || at < 0) return <p className="m-0">{text}</p>
  const href = `https://${site}`
  return (
    <p className="m-0">
      {text.slice(0, at)}
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-accent-text underline"
        onClick={(e) => {
          if (getPlatform().openExternal(href)) e.preventDefault()
        }}
      >
        {site}
      </a>
      {text.slice(at + site.length)}
    </p>
  )
}

function AgentCard({ agent }: { agent: Agent }) {
  const { id, name, page } = agent
  const client = useTalosClient()
  const signIn = client.agentSignIn
  const [now, setNow] = useState<AgentSignInStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [typed, setTyped] = useState('')
  const latest = useRef(0)

  /** Only the answer to the last ask counts: a look that was under way must not undo a tap. */
  const ask = useCallback(async (f: () => Promise<AgentSignInStatus>) => {
    const mine = ++latest.current
    try {
      const s = await f()
      if (mine !== latest.current) return
      setNow(s)
      setError(null)
    } catch (e) {
      if (mine === latest.current) setError(why(e))
    }
  }, [])
  const tap = async (f: () => Promise<AgentSignInStatus>) => {
    setBusy(true)
    await ask(f)
    setBusy(false)
  }

  useEffect(() => {
    if (signIn) void ask(() => signIn.status(id))
    return () => {
      latest.current++
    }
  }, [signIn, ask, id])
  const waits = now !== null && WAITS.includes(now.phase)
  useEffect(() => {
    if (!signIn || !waits) return
    const look = () => {
      if (document.visibilityState === 'visible') void ask(() => signIn.status(id))
    }
    const t = setInterval(look, POLL_MS)
    document.addEventListener('visibilitychange', look) // back from the sign-in page
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', look)
    }
  }, [signIn, waits, ask, id])

  if (!signIn || (agent.kept && (!now || now.message === AGENT_UNKNOWN_HERE))) return null
  const start = (here = macSettingsHere()) => void tap(() => signIn.start(id, here))
  const bring = (e: FormEvent) => {
    e.preventDefault()
    const code = typed.trim()
    if (!code) return
    setTyped('')
    void tap(() => signIn.code(id, code))
  }
  const cancel = () => void tap(() => signIn.cancel(id))
  const phase = now?.phase
  // on the Mac itself the page is open in its browser, so the code is asked for also when this device can't check the link
  const pastes = phase === 'paste' && (!now?.unproven || macSettingsHere())
  const size = now?.fetchMb === undefined ? null : `${now.fetchMb} MB`
  const main = (label: string, onClick: () => void) => (
    <Button variant="primary" className="self-start" disabled={busy} onClick={onClick}>
      {label}
    </Button>
  )
  const line = (text: string) => <p className="m-0">{text}</p>

  return (
    <div data-testid="agent-card" className="incised flex flex-col gap-3 rounded-card bg-surface p-4">
      <div>
        <h3 className="m-0 text-lg font-semibold">{name}</h3>
        <p className="m-0 text-text-2">{agent.plan}</p>
      </div>
      <div role="status" className="flex flex-col gap-3 empty:hidden" data-testid="agent-card-state">
        {now === null && !error && line('Loading…')}
        {phase === 'in' && <p className="m-0 font-medium">Signed in</p>}
        {phase === 'missing' &&
          line(macWords(`You are signed in, but the program ${name} needs is missing on your Mac.`))}
        {phase === 'ended' && line(`Your sign-in has ended. ${name} threads wait until you sign in again.`)}
        {phase === 'fetching' && line(`Getting the program ${name} needs: ${now?.doneMb ?? 0} of ${size}.`)}
        {phase === 'starting' && line('One moment…')}
        {phase === 'browser' &&
          line(
            now?.unproven
              ? 'Your browser did not open.'
              : now?.url
                ? `${macSettingsHere() ? 'Your browser did not open. ' : ''}Open ${page} here and sign in. This card then goes on by itself.`
                : `Sign in on ${page} in your browser. This card then goes on by itself.`,
          )}
        {phase === 'code' && now?.code && (
          <>
            {line(`Sign in on ${page} and type in this code:`)}
            <p data-testid="agent-code" className="m-0 select-all font-mono text-3xl font-semibold tracking-wider">
              {now.code}
            </p>
            <p className="m-0 select-all break-all text-sm text-text-2">{now.url?.replace('https://', '')}</p>
          </>
        )}
        {pastes && line(`Sign in on ${page}. At the end it shows a code. Copy it and put it in here:`)}
        {(phase === 'code' || (phase === 'paste' && !pastes)) &&
          now?.unproven &&
          line(
            macSettingsHere()
              ? 'A sign-in with a code is waiting. You can sign in here instead.'
              : macWords(
                  'This device can’t check that a code comes from your Mac, so it shows none. Sign in on your Mac: open Talos there, then Settings, Other agents.',
                ),
          )}
        {phase === 'failed' && <Said text={now?.message ?? 'That did not work. Try again.'} site={agent.site} />}
        {phase === 'missing' && now?.message && line(now.message)}
      </div>
      {error && (
        <p role="alert" className="m-0 text-danger">
          {error}
        </p>
      )}
      {['out', 'ended', 'failed'].includes(phase ?? '') && (
        <>
          <p className="m-0 text-sm text-text-2">{agent.data}</p>
          {size && (
            <p className="m-0 text-sm text-text-2">
              {macWords(`Your Mac first gets the program ${name} needs (${size} to download).`)}
            </p>
          )}
          {main(
            `${phase === 'out' ? 'Sign in' : phase === 'ended' ? 'Sign in again' : 'Try again'}${size ? ` (${size})` : ''}`,
            () => start(),
          )}
        </>
      )}
      {phase === 'missing' && main(`Get it (${size})`, () => start())}
      {phase === 'code' && now?.unproven && macSettingsHere() && main('Sign in here', () => start(true))}
      {phase === 'browser' && !now?.url && macSettingsHere() && main('Open the page again', () => start(true))}
      {(phase === 'code' || phase === 'browser' || phase === 'paste') && now?.url && (
        <Button
          variant="primary"
          className="self-start"
          onClick={() => {
            // both in the tap itself: a browser opens no page and fills no clipboard after a wait
            if (now.code) void getPlatform().clipboard.write(now.code)
            if (now.url) getPlatform().openExternal(now.url)
          }}
        >
          {now.code ? 'Copy the code and open the page' : 'Open the page'}
        </Button>
      )}
      {pastes && (
        <form className="flex gap-2" onSubmit={bring}>
          <Input
            aria-label="The code from the page"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={2000}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
          <Button type="submit" variant="outline" className="shrink-0" disabled={busy || !typed.trim()}>
            Done
          </Button>
        </form>
      )}
      {waits && (
        <div className="flex flex-wrap gap-2">
          {phase === 'browser' && !macSettingsHere() && !now?.url && (
            <Button variant="outline" disabled={busy} onClick={() => start(false)}>
              Use a code instead
            </Button>
          )}
          <Button variant="outline" disabled={busy} onClick={cancel}>
            Cancel
          </Button>
        </div>
      )}
      {(phase === 'in' || phase === 'missing') && (
        <Button
          variant="outline"
          className="self-start"
          disabled={busy}
          onClick={() => void tap(() => signIn.signOut(id))}
        >
          Sign out
        </Button>
      )}
      {error && !now && main('Try again', () => void tap(() => signIn.status(id)))}
    </div>
  )
}
