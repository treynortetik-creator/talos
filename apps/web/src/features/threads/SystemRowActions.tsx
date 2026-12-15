// The buttons a system row offers (protocol MessageAction): open_terminal is client-side only, no signature, nothing sent anywhere. An
// action this client cannot carry out (a phone or a browser whose Mac does not list the remote terminal) draws nothing, so the row is its
// text alone. mcp_signin is the sign-in card (features/mcp-signin): its paste box sends a signed frame of its own.
import { MCP_SIGN_IN_FEATURE, type MessageActionT } from '@talos-app/protocol'
import { useNavigate } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { Button } from '../../ui/button.tsx'
import { McpSignInCard } from '../mcp-signin/McpSignInCard.tsx'
import { canOpenTerminal, openTerminal } from '../terminal/openTerminal.ts'
import { MESSAGE_ACTION_LABEL } from './messageActionWords.ts'

export function SystemRowActions({ actions }: { actions: readonly MessageActionT[] }) {
  const navigate = useNavigate()
  const macFeatures = useTalos((s) => s.presence.features)
  // one button per distinct action (the same action twice is one button), so a key made of the action itself is unique
  const seen = new Set<string>()
  const shown = actions.filter((a) => {
    const k = a.kind === 'open_terminal' ? `${a.kind}:${a.thread}` : `${a.kind}:${a.thread ?? ''}:${a.server}`
    if (seen.has(k)) return false
    if (a.kind === 'open_terminal' && !canOpenTerminal(macFeatures)) return false
    if (a.kind === 'mcp_signin' && !macFeatures?.includes(MCP_SIGN_IN_FEATURE)) return false
    seen.add(k)
    return true
  })
  if (shown.length === 0) return null
  return (
    <div className="mt-1 flex flex-wrap justify-center gap-2" data-testid="msg-actions">
      {shown.map((a) =>
        a.kind === 'open_terminal' ? (
          <Button
            key={`${a.kind}:${a.thread}`}
            type="button"
            onClick={() => openTerminal(a.thread, navigate)}
            data-testid="msg-action-open-terminal"
          >
            {MESSAGE_ACTION_LABEL[a.kind]}
          </Button>
        ) : (
          <McpSignInCard
            key={`${a.kind}:${a.thread ?? ''}:${a.server}`}
            server={a.server}
            {...(a.host ? { host: a.host } : {})}
            {...(a.thread ? { fromThread: true } : {})}
          />
        ),
      )}
    </div>
  )
}
