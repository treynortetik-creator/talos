// Screen 5 of the wizard and the connection page: status line, Pause, Edit filters, Recent deliveries, Rotate secret,
// Disconnect (spec 7.7).

import { useId, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { clockTime } from '../../lib/format.ts'
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogTitle, Input } from '../../ui/index.ts'
import { Link } from '../../ui/link.tsx'
import { ThreadOption } from '../../ui/ThreadOption.tsx'
import { copyText, relativeTime, useNow } from '../cards/util.ts'
import { useWriteBlock } from '../settings/offline.ts'
import { type Conn, type Spec, statusWord, useConnections, useDeliveries } from './data.ts'
import { SlackReplyRow } from './SlackReplyRow.tsx'
import { filterLabel, IDENTITY_LINE, identityOf } from './slackBot.ts'
import { withAgent } from './template.tsx'
import { useWorkGate, WorkEnableDialog } from './WorkEnable.tsx'

// Apps Script modules (claim) and provisioned ones (Linear, Calendly): a new secret cannot reach the pasted script or
// the vendor's webhook yet, so Rotate would silently break them. Re-claim support is a follow-up.
const NO_ROTATE = new Set<string>(['gmail', 'gmail_work', 'gcal', 'forward', 'linear', 'calendly'])

// Work mail no longer has a setup tile. Keep its switch with the saved connection.
function WorkMailSwitch({ spec }: { spec: Spec }) {
  const on = useWorkGate().isUnlocked(spec)
  const readOnly = useWriteBlock() !== null
  const [mode, setMode] = useState<'enable' | 'disable' | null>(null)
  return (
    <>
      <Button variant="outline" onClick={() => setMode(on ? 'disable' : 'enable')}>
        {on ? 'Turn off' : 'Turn on'} {spec.name}
      </Button>
      {mode && <WorkEnableDialog spec={spec} mode={mode} readOnly={readOnly} onClose={() => setMode(null)} />}
    </>
  )
}

export function ConnectionPanel({
  conn,
  spec,
  onChange,
  onDisconnected,
}: {
  conn: Conn
  spec: Spec | undefined
  onChange: (c: Conn) => void
  onDisconnected: () => void
}) {
  const client = useTalosClient()
  const threads = useTalos((s) => s.threads)
  const nameId = useId()
  const threadId = useId()
  const [nameText, setNameText] = useState<string | null>(null)
  const now = useNow(30_000)
  const agentName = useTalos((s) => s.config?.agent.name ?? 'Talos')
  const [showFilters, setShowFilters] = useState(false)
  const [filters, setFilters] = useState<Record<string, boolean>>(() => ({
    ...Object.fromEntries((spec?.filters ?? []).map((f) => [f.key, f.default])),
    ...conn.filters,
  }))
  const [showDeliveries, setShowDeliveries] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const deliveries = useDeliveries(conn.id)

  const act = async (fn: () => Promise<void>) => {
    setError(null)
    try {
      await fn()
    } catch {
      setError('That did not go through. Nothing was changed.')
    }
  }

  const name = spec?.name ?? conn.name
  const canRotate = !NO_ROTATE.has(conn.integration)
  return (
    <section aria-label={`${name} connection`} className="space-y-3">
      <p className="text-text" data-testid="conn-status">
        <strong data-mask>{name}</strong> ·{' '}
        {identityOf(conn) ? (
          <>
            <span data-testid="conn-identity">{IDENTITY_LINE[identityOf(conn) ?? 'owner']}</span>
            {' · '}
          </>
        ) : null}
        <Badge tone={conn.status === 'active' ? 'ok' : 'warn'}>{statusWord(conn.status)}</Badge>
        {' · '}
        {conn.last_event_at ? lastEventLine(conn.last_event_at, now) : 'No events yet'}
        {' · '}
        {conn.kept_24h} kept / {conn.received_24h} received today
      </p>
      {spec?.retired ? (
        <p className="text-sm text-text-2" data-testid="conn-retired">
          {spec.retired}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          onClick={() =>
            act(async () => {
              onChange(
                await client.api.connections.patch(conn.id, {
                  status: conn.status === 'paused' ? 'active' : 'paused',
                }),
              )
            })
          }
        >
          {conn.status === 'paused' ? 'Resume' : 'Pause'}
        </Button>
        <Button variant="outline" aria-expanded={showFilters} onClick={() => setShowFilters((v) => !v)}>
          Edit filters
        </Button>
        <Button variant="outline" aria-expanded={showDeliveries} onClick={() => setShowDeliveries((v) => !v)}>
          Recent deliveries
        </Button>
        {spec?.id === 'gmail_work' && conn.integration === 'gmail_work' && <WorkMailSwitch spec={spec} />}
        {canRotate ? (
          <Link
            className="inline-flex min-h-11 items-center text-accent-text underline"
            to="/settings/advanced?section=connection-keys"
          >
            Manage connection keys
          </Link>
        ) : null}
        <Button variant="danger" onClick={() => setConfirmDelete(true)}>
          Disconnect
        </Button>
      </div>

      <div className="flex flex-col gap-2" data-testid="conn-edit">
        <div className="flex flex-col gap-1 text-sm text-text-2">
          <label htmlFor={nameId}>Name</label>
          <div className="flex gap-2">
            <Input
              id={nameId}
              data-mask
              value={nameText ?? conn.name}
              maxLength={80}
              onChange={(e) => setNameText(e.target.value)}
            />
            <Button
              variant="outline"
              disabled={nameText === null || nameText.trim() === '' || nameText.trim() === conn.name}
              onClick={() =>
                act(async () => {
                  onChange(await client.api.connections.patch(conn.id, { name: (nameText ?? '').trim() }))
                  setNameText(null)
                })
              }
            >
              Rename
            </Button>
          </div>
        </div>
        <div className="flex flex-col gap-1 text-sm text-text-2">
          <label htmlFor={threadId}>Posts to</label>
          <select
            id={threadId}
            value={conn.thread}
            className="min-h-11 rounded-button border border-line bg-surface px-3 text-text"
            onChange={(e) =>
              void act(async () => onChange(await client.api.connections.patch(conn.id, { thread: e.target.value })))
            }
          >
            {threads
              .filter((t) => (!t.archived && (t.kind !== 'system' || t.id === 'inbox')) || t.id === conn.thread)
              .map((t) => (
                <ThreadOption key={t.id} value={t.id}>
                  {t.name}
                </ThreadOption>
              ))}
          </select>
          <span>New events go to this thread. Events already in the Inbox stay where they are.</span>
        </div>
      </div>

      {identityOf(conn) === 'bot' ? <SlackReplyRow connectionId={conn.id} /> : null}

      {canRotate ? null : <p className="text-sm text-text-2">Rotating the secret is not supported for this app yet.</p>}

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}

      {showFilters ? (
        <fieldset className="space-y-1 rounded-card border border-line p-3">
          <legend className="px-1 text-sm text-text-2">
            {identityOf(conn) === 'bot' ? 'What reaches the agent' : 'What reaches you'}
          </legend>
          {(spec?.filters ?? []).length === 0 ? <p className="text-sm text-text-2">No filters for this app.</p> : null}
          {(spec?.filters ?? []).map((f) => (
            <label key={f.key} className="flex min-h-11 items-center gap-2 text-text">
              <input
                type="checkbox"
                className="size-5"
                checked={filters[f.key] ?? f.default}
                onChange={(e) => setFilters((cur) => ({ ...cur, [f.key]: e.target.checked }))}
              />
              {withAgent(filterLabel(f.key, f.label, identityOf(conn)), agentName)}
            </label>
          ))}
          <Button onClick={() => act(async () => onChange(await client.api.connections.patch(conn.id, { filters })))}>
            Save filters
          </Button>
        </fieldset>
      ) : null}

      {showDeliveries ? (
        <div className="rounded-card border border-line p-3">
          <h3 className="mb-1 text-sm font-medium text-text">Recent deliveries</h3>
          {deliveries.loading ? <p className="text-sm text-text-2">Loading…</p> : null}
          {deliveries.data && deliveries.data.length === 0 ? (
            <p className="text-sm text-text-2">Nothing has arrived yet.</p>
          ) : null}
          <ul className="divide-y divide-line font-mono text-xs">
            {(deliveries.data ?? []).slice(0, 20).map((d) => (
              <li key={`${d.at}:${d.status}:${d.reason ?? ''}`} className="flex gap-3 py-1 text-text">
                <span>{clockTime(d.at)}</span>
                <span>{d.status}</span>
                <span className="min-w-0 flex-1 break-words text-text-2">{d.reason ?? ''}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent aria-describedby="disconnect-desc">
          <DialogTitle className="text-lg font-medium text-text">Disconnect {name}?</DialogTitle>
          <DialogDescription id="disconnect-desc" className="mt-1 text-sm text-text-2">
            Events from {name} stop arriving. Existing inbox items stay.
          </DialogDescription>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() =>
                act(async () => {
                  await client.api.connections.delete(conn.id)
                  setConfirmDelete(false)
                  onDisconnected()
                })
              }
            >
              Disconnect
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  )
}

export function lastEventLine(iso: string, now: number): string {
  const r = relativeTime(iso, now)
  return r === 'now' || r === '' ? 'Last event just now' : `Last event ${r} ago`
}

export function ConnectionKeys() {
  return (
    <div className="flex flex-col gap-4">
      <h2 className="m-0 font-display text-xl font-semibold">Manage connection keys</h2>
      <ConnectionKeyList />
    </div>
  )
}

function ConnectionKeyList() {
  const connections = useConnections()
  if (connections.loading) return <p>Loading connected apps…</p>
  if (connections.error)
    return (
      <p role="alert">
        Couldn't load connected apps. <Button onClick={connections.reload}>Retry</Button>
      </p>
    )
  const eligible = connections.data?.filter((c) => !NO_ROTATE.has(c.integration)) ?? []
  return (
    <section aria-label="Connection keys" className="space-y-4">
      {eligible.length ? (
        eligible.map((c) => <ConnectionKey key={c.id} conn={c} />)
      ) : (
        <p>No connected apps offer key rotation.</p>
      )}
    </section>
  )
}

function ConnectionKey({ conn }: { conn: Conn }) {
  const client = useTalosClient()
  const [secret, setSecret] = useState<string | null>(null)
  const [error, setError] = useState(false)
  async function rotate() {
    setError(false)
    try {
      setSecret((await client.api.connections.rotate(conn.id)).secret)
    } catch {
      setError(true)
    }
  }
  return (
    <div>
      <h3 data-mask>{conn.name}</h3>
      <Button variant="outline" onClick={rotate}>
        Rotate secret
      </Button>
      {error && <p role="alert">Couldn’t rotate the secret.</p>}
      {secret ? (
        <div className="rounded-card border border-line p-3" role="status">
          <p className="text-sm text-text">New secret (shown once). The old one keeps working for 24 hours.</p>
          <code className="block break-all font-mono text-sm text-text" data-testid="rotated-secret">
            {secret}
          </code>
          <Button variant="outline" onClick={() => void copyText(secret)}>
            Copy
          </Button>
        </div>
      ) : null}
    </div>
  )
}
