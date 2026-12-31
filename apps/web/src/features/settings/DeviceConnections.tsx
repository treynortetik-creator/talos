import { useState } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import { Button } from '../../ui/index.ts'
import { Link } from '../../ui/link.tsx'
import type { Conn, useConnections } from '../integrations/data.ts'

type Connections = ReturnType<typeof useConnections>

export function RemovalConnections({ deviceId, connections }: { deviceId: string; connections: Connections }) {
  const { data } = connections
  if (!data)
    return (
      <Link to="/settings/integrations" className="block text-accent-text underline">
        Review connections
      </Link>
    )
  const affected = data.filter((c) => c.setup_device_id === deviceId && c.status !== 'paused')
  return (
    <>
      {affected.length > 0 && (
        <span className="block break-words">
          This pauses these connections: <span data-mask>{affected.map((c) => c.name).join(', ')}</span>.
        </span>
      )}
      {data.some((c) => !c.setup_device_id && c.status !== 'paused') && (
        <span className="block">
          Talos doesn’t know which device set up some connections, so those keep running.{' '}
          <Link to="/settings/integrations" className="text-accent-text underline">
            {data.length === 1 ? 'Review 1 connection' : `Review all ${data.length} connections`}
          </Link>
        </span>
      )}
    </>
  )
}

function PausedConnection({ conn, reload }: { conn: Conn; reload: () => void }) {
  const client = useTalosClient()
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle')
  async function resume() {
    setState('busy')
    try {
      await client.api.connections.patch(conn.id, { status: 'active' })
      reload()
    } catch {
      setState('failed')
    }
  }
  return (
    <li className="flex items-center justify-between gap-3 py-1">
      <div className="min-w-0 break-words">
        <span data-mask>{conn.name}</span>
        {state === 'failed' && (
          <p role="alert" className="m-0 text-danger">
            Couldn’t resume this connection.
          </p>
        )}
      </div>
      <Button variant="outline" disabled={state === 'busy'} aria-label={`Resume ${conn.name}`} onClick={resume}>
        Resume
      </Button>
    </li>
  )
}

// Kept on the account page so a person who removed this very device can resume from another one.
export function PausedConnections({ connections }: { connections: Connections }) {
  const { data, reload } = connections
  const paused = data?.filter((c) => c.status === 'paused' && c.paused_by_device_removal)
  if (!paused?.length) return null
  return (
    <div role="status" className="my-3 rounded-card border border-line bg-surface p-3">
      <p className="m-0 text-sm text-text-2">Paused when you removed a device</p>
      <ul className="m-0 list-none divide-y divide-line p-0">
        {paused.map((conn) => (
          <PausedConnection key={conn.id} conn={conn} reload={reload} />
        ))}
      </ul>
    </div>
  )
}
