// Memory > Nyx: sign in, search and open pages through the Mac, which holds the Nyx sign-in and bounds every call. Nothing Nyx
// returns is kept here beyond what is on screen: a page is opened live each time, so one that stopped being visible says so.
// The Open Nyx link and the address form stay on the screen above this, whatever state it is in.
import { NYX_READ_FEATURE, parseNyxUrl } from '@talos-app/protocol'
import { useCallback, useEffect, useId, useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { getPlatform } from '../../lib/platform.ts'
import type { NyxHit, NyxReadResult } from '../../lib/v2Client.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { Button, Input } from '../../ui/index.ts'
import { NYX_TEXT } from './nyxText.ts'

/** Whose page it is: the owner's own, the team's name, or the company's. */
const labelOf = (h: NyxHit) =>
  h.scope === 'mine' ? NYX_TEXT.mine : h.scope === 'company' ? NYX_TEXT.company : (h.team_name ?? 'Team')

/** The address to open for sign-in, only when it is on the Nyx the owner saved (the answer came through the relay). */
export function ownSignInUrl(saved: string, url: string | undefined): string | null {
  const base = parseNyxUrl(saved)
  try {
    const u = new URL(url ?? '')
    return base && u.origin === base.origin && u.pathname === '/authorize' ? u.href : null
  } catch {
    return null
  }
}

type View = 'loading' | 'out' | 'in' | 'expired' | 'fail'

type Props = {
  saved: string
  /** Nyx is signed in, or its sign-in is under way here: the screen's own "Next: Sign in to Nyx" line has done its job. */
  onSignIn: () => void
}

export function NyxSearch({ saved, onSignIn }: Props) {
  const client = useTalosClient()
  // an older Mac, or a client that cannot ask one: only the existing link
  if (useFeature(NYX_READ_FEATURE) !== 'on' || !client.nyxRead) return null
  return <NyxPanel saved={saved} onSignIn={onSignIn} nyx={client.nyxRead} />
}

function NyxPanel({
  saved,
  onSignIn,
  nyx,
}: Props & { nyx: NonNullable<ReturnType<typeof useTalosClient>['nyxRead']> }) {
  const box = useId()
  const [view, setView] = useState<View>('loading')
  const [note, setNote] = useState<string | null>(null)
  const [retry, setRetry] = useState<(() => void) | null>(null)
  const [waiting, setWaiting] = useState(false)
  // the checked sign-in address, kept as a link: a tab opened after a round trip is often blocked (Safari, iPhone)
  const [signInUrl, setSignInUrl] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<NyxHit[] | null>(null)
  const [page, setPage] = useState<(NyxReadResult['page'] & object) | null>(null)
  const [gone, setGone] = useState(false)

  /** Runs one call and sorts its answer into a view; resolves with the answer only when it is a result. */
  const run = useCallback(
    async (call: () => Promise<NyxReadResult>, again: () => void): Promise<NyxReadResult | null> => {
      setBusy(true)
      try {
        const r = await call()
        if (r.state === 'expired') {
          setWaiting(false)
          setView('expired')
          return null
        }
        if (r.state === 'signed_out') {
          setView('out')
          return r
        }
        if (r.state === 'timeout' || r.state === 'unavailable') throw new Error('slow')
        return r
      } catch (e) {
        setNote(e instanceof TalosClientError && e.code === 'mac_offline' ? NYX_TEXT.macOffline : NYX_TEXT.slow)
        setRetry(() => again)
        setView('fail')
        return null
      } finally {
        setBusy(false)
      }
    },
    [],
  )

  const check = useCallback(
    async (fromSignIn = false) => {
      const r = await run(
        () => nyx.status(),
        () => void check(fromSignIn),
      )
      if (!r) return
      setNote(r.state === 'signed_in' || !fromSignIn ? null : NYX_TEXT.notYet)
      if (r.state === 'signed_in') {
        setWaiting(false)
        onSignIn()
      }
      setView(r.state === 'signed_in' ? 'in' : 'out')
    },
    [nyx, run, onSignIn],
  )
  useEffect(() => {
    void check()
  }, [check])

  const signIn = async () => {
    const r = await run(
      () => nyx.signIn(),
      () => void signIn(),
    )
    if (!r) return
    const url = ownSignInUrl(saved, r.url)
    if (!url) {
      setNote(NYX_TEXT.badAddress)
      setRetry(null)
      setView('fail')
      return
    }
    getPlatform().openExternal(url)
    setNote(null)
    setSignInUrl(url)
    setWaiting(true)
    onSignIn()
    setView('out')
  }

  const doSearch = async () => {
    const text = q.trim()
    if (!text || busy) return
    setPage(null)
    setGone(false)
    const r = await run(
      () => nyx.search(text),
      () => void doSearch(),
    )
    if (r?.state === 'ok') {
      setHits(r.items ?? [])
      setView('in')
    }
  }

  const openPage = async (id: string) => {
    setGone(false)
    const r = await run(
      () => nyx.open(id),
      () => void openPage(id),
    )
    if (r?.state === 'gone') {
      setGone(true)
      setPage(null)
      return
    }
    if (r?.state === 'ok' && r.page) setPage(r.page)
  }

  const signOut = async () => {
    const r = await run(
      () => nyx.signOut(),
      () => void signOut(),
    )
    if (!r) return
    setHits(null)
    setPage(null)
    setWaiting(false)
    setNote(null)
    setView('out')
  }

  if (view === 'loading')
    return (
      <p role="status" className="m-0 text-text-2">
        {NYX_TEXT.loading}
      </p>
    )

  if (view === 'fail')
    return (
      <div className="flex flex-col gap-2" data-testid="nyx-search-fail">
        <p role="alert" className="m-0 text-sm text-danger">
          {note}
        </p>
        {retry && (
          <div>
            <Button variant="outline" onClick={retry}>
              {NYX_TEXT.tryAgain}
            </Button>
          </div>
        )}
      </div>
    )

  if (view === 'expired' || view === 'out')
    return (
      <div className="flex flex-col gap-2" data-testid="nyx-signin">
        <p role="status" className="m-0 text-sm text-text-2">
          {view === 'expired' ? NYX_TEXT.expired : waiting ? NYX_TEXT.waiting : NYX_TEXT.notSignedIn}
        </p>
        {note && (
          <p role="status" className="m-0 text-sm text-text-2">
            {note}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {waiting && (
            <Button disabled={busy} onClick={() => void check(true)}>
              {NYX_TEXT.signedInDone}
            </Button>
          )}
          {waiting && signInUrl && (
            <a
              href={signInUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center text-sm text-accent-text underline"
            >
              {NYX_TEXT.signInLink}
            </a>
          )}
          {/* a sign-in page runs out after a few minutes: once a check found no sign-in, a fresh one can be started */}
          {(!waiting || note) && (
            <Button variant={waiting ? 'outline' : 'primary'} disabled={busy} onClick={() => void signIn()}>
              {NYX_TEXT.signInStart}
            </Button>
          )}
        </div>
      </div>
    )

  return (
    <div className="flex flex-col gap-3" data-testid="nyx-search">
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void doSearch()
        }}
      >
        <label htmlFor={box} className="font-medium">
          {NYX_TEXT.searchLabel}
        </label>
        <div className="flex gap-2">
          <Input id={box} type="search" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} />
          <Button type="submit" aria-busy={busy} disabled={busy}>
            {busy ? NYX_TEXT.searching : NYX_TEXT.search}
          </Button>
        </div>
      </form>
      {gone && (
        <p role="status" className="m-0 text-sm text-text-2">
          {NYX_TEXT.gone}
        </p>
      )}
      {page ? (
        <article className="flex flex-col gap-2" data-testid="nyx-page">
          <h2 className="m-0 text-lg font-semibold">{page.title}</h2>
          <span data-testid="nyx-label" className="text-sm text-text-2">
            {labelOf(page)}
          </span>
          {/* plain text, never markup: a page is data from outside */}
          <pre className="m-0 whitespace-pre-wrap break-words font-sans text-sm">{page.body}</pre>
          <div>
            <Button variant="outline" onClick={() => setPage(null)}>
              {NYX_TEXT.back}
            </Button>
          </div>
        </article>
      ) : (
        hits &&
        (hits.length === 0 ? (
          <p role="status" className="m-0 text-text-2">
            {NYX_TEXT.none}
          </p>
        ) : (
          <ul aria-label={NYX_TEXT.results} className="m-0 flex list-none flex-col gap-2 p-0">
            {hits.map((h) => (
              <li key={h.id} className="flex flex-col gap-1 rounded border border-line/60 p-3">
                <span data-testid="nyx-label" className="text-xs text-text-2">
                  {labelOf(h)}
                </span>
                <span className="font-medium">{h.title}</span>
                {h.snippet && <span className="text-sm text-text-2">{h.snippet}</span>}
                <div>
                  <Button
                    variant="outline"
                    aria-label={`${NYX_TEXT.openPage} ${h.title}`}
                    disabled={busy}
                    onClick={() => void openPage(h.id)}
                  >
                    {NYX_TEXT.openPage}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ))
      )}
      <div>
        <Button variant="outline" disabled={busy} onClick={() => void signOut()}>
          {NYX_TEXT.signOut}
        </Button>
      </div>
    </div>
  )
}
