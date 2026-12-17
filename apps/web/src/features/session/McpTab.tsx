// The session panel's Tools tab. On an SDK Main it lists the servers the SDK reports (`session.mcp_servers`): each with its status in
// plain words and its tool count, a Sign in button when it needs one, and an on/off switch (the same toggle `/mcp enable|disable`
// uses). The connectors of the owner's Claude account are their own group: Talos cannot add them, so a connector that is not connected
// links to claude.ai. A tmux Main sends no such list, and the tab then shows the mod's inventory as before. A thread with its own session
// gets the inventory view, never Main's list.
import {
  CLAUDE_ACCOUNT_CONNECTORS_URL,
  leadThreadFor,
  type McpServerEntryT,
  type SessionInventoryT,
} from '@talos-app/protocol'
import { useState } from 'react'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { getPlatform } from '../../lib/platform.ts'
import { Badge, Button, buttonVariants } from '../../ui/index.ts'
import { Switch } from '../../ui/switch.tsx'
import { startMcpSignIn } from '../mcp-signin'
import {
  groupMcpServers,
  isOwnTalosServer,
  mcpStatusWords,
  toolCountWords,
  MCP_TOOLS_TEXT as W,
} from './mcpTools.logic.ts'
import { useSessionController } from './store.ts'

const tone = (s: McpServerEntryT) =>
  s.status === 'connected' ? 'ok' : s.status === 'failed' || s.status === 'needs-auth' ? 'warn' : 'neutral'

function Row({ s, children }: { s: McpServerEntryT; children?: React.ReactNode }) {
  const count = toolCountWords(s)
  return (
    <li className="flex min-h-11 items-center justify-between gap-3 py-2" data-testid="mcp-row" data-server={s.name}>
      <span className="min-w-0 truncate text-sm font-medium">{s.name}</span>
      <span className="flex shrink-0 items-center gap-2 text-xs text-text-2">
        {count}
        <Badge tone={tone(s)}>{mcpStatusWords(s.status)}</Badge>
        {children}
      </span>
    </li>
  )
}

// Talos's own server: a read-only row (status shows, a failure keeps its warning tone), no switch, no sign-in, nothing to focus.
function TalosOwnRow({ s }: { s: McpServerEntryT }) {
  return (
    <Row s={s}>
      <span className="text-xs text-text-2">
        {W.ownNote}
        <span className="sr-only"> {W.ownNoteHidden}</span>
      </span>
    </Row>
  )
}

function OwnRow({ s, threadId }: { s: McpServerEntryT; threadId: string }) {
  const ctl = useSessionController()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const on = s.status !== 'disabled'
  const flip = (next: boolean) => {
    setBusy(true)
    void ctl
      .runPalette(threadId, { source: 'builtin', name: 'mcp', args: `${next ? 'enable' : 'disable'} ${s.name}` })
      .finally(() => setBusy(false))
  }
  // As the sign-in card: the tab opens in the click itself (a browser blocks one opened after a wait), then goes to the page the signed reply names.
  const signIn = async () => {
    setNote('')
    const tab = window.open('about:blank', '_blank')
    if (tab) tab.opener = null
    const r = await startMcpSignIn(s.name)
    if (r.ok && r.url && tab) tab.location.href = r.url
    else tab?.close()
    if (!r.ok && r.why) setNote(r.why)
  }
  return (
    <Row s={s}>
      {note && (
        <span className="text-xs text-text-2" role="status" data-testid="mcp-signin-note">
          {note}
        </span>
      )}
      {s.status === 'needs-auth' && (
        <Button variant="outline" onClick={() => void signIn()}>
          {W.signIn}
        </Button>
      )}
      <Switch checked={on} disabled={busy} onCheckedChange={flip} aria-label={W.switchLabel(s.name)} />
    </Row>
  )
}

function AccountRow({ s }: { s: McpServerEntryT }) {
  return (
    <Row s={s}>
      {s.status !== 'connected' && (
        <a
          href={CLAUDE_ACCOUNT_CONNECTORS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={`${buttonVariants({ variant: 'outline' })} no-underline`}
          onClick={(e) => {
            if (getPlatform().openExternal(CLAUDE_ACCOUNT_CONNECTORS_URL)) e.preventDefault()
          }}
        >
          {W.connectOnClaude}
        </a>
      )}
    </Row>
  )
}

function SdkTools({ servers, threadId }: { servers: McpServerEntryT[]; threadId: string }) {
  const { own, account } = groupMcpServers(servers)
  return (
    <div className="flex flex-col gap-4 py-1" data-testid="mcp-sdk-tools">
      {own.length > 0 && (
        <section aria-label={W.ownTitle} className="flex flex-col gap-1" data-testid="mcp-group-own">
          <h4 className="m-0 text-sm font-medium">{W.ownTitle}</h4>
          <ul className="m-0 list-none divide-y divide-line p-0">
            {own.map((s) =>
              isOwnTalosServer(s) ? (
                <TalosOwnRow key={s.name} s={s} />
              ) : (
                <OwnRow key={s.name} s={s} threadId={threadId} />
              ),
            )}
          </ul>
        </section>
      )}
      {account.length > 0 && (
        <section aria-label={W.accountTitle} className="flex flex-col gap-1" data-testid="mcp-group-account">
          <h4 className="m-0 text-sm font-medium">{W.accountTitle}</h4>
          <p className="m-0 text-xs text-text-2">{W.accountNote}</p>
          <ul className="m-0 list-none divide-y divide-line p-0">
            {account.map((s) => (
              <AccountRow key={s.name} s={s} />
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

export function McpTab({ inventory, threadId }: { inventory: SessionInventoryT | undefined; threadId: string }) {
  const ctl = useSessionController()
  const servers = useStore(ctl.store, (s) => s.mcpServers)
  // Main's list and its switch are for the thread Main answers: a thread with its own session has a different one
  const ownSession = useTalos((c) => (c.config ? leadThreadFor(c.config, threadId) !== undefined : false))
  if (!ownSession && servers && servers.length > 0) return <SdkTools servers={servers} threadId={threadId} />
  if (!inventory || inventory.mcp_servers.length === 0) return <p className="m-0 py-3 text-sm text-text-2">{W.none}</p>
  return (
    <ul className="m-0 list-none divide-y divide-line p-0 py-1">
      {inventory.mcp_servers.map((s) => (
        <li key={s.name} className="flex min-h-11 items-center justify-between gap-3 py-2">
          <span className="min-w-0 truncate text-sm font-medium">{s.name}</span>
          <span className="flex items-center gap-2 text-xs text-text-2">
            {s.tools} {s.tools === 1 ? 'action' : 'actions'}
            <Badge tone={s.status === 'connected' ? 'ok' : 'neutral'}>
              {s.status === 'connected' ? 'Connected' : 'Unknown'}
            </Badge>
          </span>
        </li>
      ))}
    </ul>
  )
}
