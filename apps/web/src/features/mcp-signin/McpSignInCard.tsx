// The sign-in card a system row offers (protocol MessageAction `mcp_signin`). It holds the server's name and its configured host, no
// address. The button sends the owner's signed start (startMcpSignIn); the page address comes back in that reply and is opened in a new tab,
// and only then does the paste box appear: for the phone's case (the page ends on localhost, which the phone cannot reach, so its address
// bar holds the code). Built like the Claude sign-in card's fields (cards/SignInFields.tsx). The pasted address is sent in a signed frame,
// never shown or kept; a start or finish that fails shows in plain words on this card (onMcpSignInNote).
import { MCP_PASTED_TOO_LONG, MCP_PASTED_WIRE_MAX } from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { Button } from '../../ui/button.tsx'
import { ShowDetails } from '../../ui/ShowDetails.tsx'
import { useAgentName } from '../threads/useThreads.ts'
import { completeMcpSignIn, onMcpSignInNote, startMcpSignIn } from './index.ts'
import { MCP_SIGN_IN_UI } from './words.ts'

/** `fromThread`: the note a thread shows. Its tap is Main's signed start all the same (a thread never signs in itself). */
export function McpSignInCard({ server, host, fromThread }: { server: string; host?: string; fromThread?: boolean }) {
  const agent = useAgentName()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  // the page address lives here only after the reply to the signed start, and only for a popup the browser did not allow
  const [page, setPage] = useState<string | null>(null)
  const [started, setStarted] = useState(false)
  const [done, setDone] = useState(false)
  const id = `mcp-signin-${server.replace(/[^a-z0-9]/gi, '-')}`
  useEffect(
    () =>
      onMcpSignInNote((n) => {
        if (n.server === server && !n.ok && n.why) setNote(n.why)
      }),
    [server],
  )
  const begin = async () => {
    if (busy) return
    setBusy(true)
    setNote('')
    // opened in the click itself (a browser blocks a tab opened after a wait), then pointed at the page once the signed reply has it
    const tab = window.open('about:blank', '_blank')
    if (tab) tab.opener = null
    try {
      const r = await startMcpSignIn(server)
      if (r.ok && r.url) {
        setStarted(true)
        if (tab) tab.location.href = r.url
        else setPage(r.url)
      } else {
        tab?.close()
        if (r.ok) {
          setDone(true)
          setNote(MCP_SIGN_IN_UI.alreadyIn(server))
        }
      }
    } finally {
      setBusy(false)
    }
  }
  const send = async () => {
    if (busy) return
    const pasted = text.trim()
    // refused here in words: a `maxLength` on the box would cut the address without a sign, and the relay refuses a longer frame
    if (pasted.length > MCP_PASTED_WIRE_MAX) {
      setNote(MCP_PASTED_TOO_LONG)
      return
    }
    setBusy(true)
    setNote(MCP_SIGN_IN_UI.working)
    try {
      const r = await completeMcpSignIn(server, pasted === '' ? undefined : pasted)
      setNote(r.ok ? MCP_SIGN_IN_UI.connected(server) : (r.why ?? MCP_SIGN_IN_UI.notConnected(server, r.status)))
      if (r.ok) {
        setText('')
        setDone(true)
      }
    } catch {
      setNote(MCP_SIGN_IN_UI.failed)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mt-2 flex min-w-0 flex-col gap-2" data-testid="mcp-signin-card">
      {host ? (
        <p className="text-xs text-text-2" data-testid="mcp-signin-host">
          {MCP_SIGN_IN_UI.atHost(host)}
        </p>
      ) : null}
      {fromThread ? (
        <div className="text-xs text-text-2" data-testid="mcp-signin-from-main">
          {MCP_SIGN_IN_UI.fromMain(agent, server)}
          <ShowDetails>/mcp reconnect {server}</ShowDetails>
        </div>
      ) : null}
      {done ? null : (
        <Button type="button" disabled={busy} onClick={() => void begin()} data-testid="mcp-signin-open">
          {fromThread ? MCP_SIGN_IN_UI.openFromMain(agent) : MCP_SIGN_IN_UI.openPage(server)}
        </Button>
      )}
      {page ? (
        <a
          href={page}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="mcp-signin-link"
          className="text-sm text-accent underline"
        >
          {MCP_SIGN_IN_UI.openAgain}
        </a>
      ) : null}
      {started && !done ? (
        <>
          <p className="text-xs text-text-2">{MCP_SIGN_IN_UI.hint}</p>
          <form
            className="flex min-w-0 flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              void send()
            }}
          >
            <label htmlFor={`${id}-paste`} className="sr-only">
              {MCP_SIGN_IN_UI.pasteLabel}
            </label>
            <input
              id={`${id}-paste`}
              data-testid="mcp-signin-paste"
              type="text"
              value={text}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              disabled={busy}
              placeholder={MCP_SIGN_IN_UI.pasteLabel}
              className="min-h-11 min-w-0 rounded-button border border-line bg-surface-2 px-3 py-2 font-mono text-base text-text"
              onChange={(e) => setText(e.target.value)}
            />
            <Button type="submit" disabled={busy} data-testid="mcp-signin-done">
              {MCP_SIGN_IN_UI.done}
            </Button>
          </form>
        </>
      ) : null}
      <p role="status" className="min-h-4 text-xs text-text-2">
        {note}
      </p>
    </div>
  )
}
