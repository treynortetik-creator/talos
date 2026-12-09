// Ported from t3code apps/web/src/components/onboarding/WelcomePage.tsx, commit a22a4f9bba (AgentRow).
// MIT, Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md.
import type { ReadinessReport } from '@talos-app/protocol'
import type { ReactNode } from 'react'
import { Button } from '../../ui/index.ts'
import { StatusDot } from '../../ui/StatusDot.tsx'
import { claudeRow } from './claudeRow.ts'

function Row({
  name,
  detail,
  status,
  ready,
}: {
  name: string
  detail?: string | null
  status: ReactNode
  ready: boolean
}) {
  return (
    <li className="flex min-h-14 items-center gap-3 py-2">
      <span className={ready ? 'text-ok' : 'text-text-2'}>
        <StatusDot shape={ready ? 'solid' : 'ring'} />
      </span>
      <div className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{name}</span>
        {detail && (
          <p className="m-0 text-sm text-text-2" style={{ overflowWrap: 'anywhere' }}>
            {detail}
          </p>
        )}
      </div>
      <span className="shrink-0 text-sm">{status}</span>
    </li>
  )
}

export function WelcomeRows({
  report,
  folder,
  paired,
  computer,
  onStart,
  busy,
  signIn,
  pair,
}: {
  report: ReadinessReport | null
  folder?: string | null
  computer: string
  paired: boolean
  onStart(): void
  busy?: boolean
  signIn?: ReactNode
  pair?: ReactNode
}) {
  const row = claudeRow(report, computer, Boolean(signIn))
  return (
    <>
      <ul
        className="m-0 list-none divide-y divide-line rounded-card border border-line bg-surface px-4"
        aria-label="Setup readiness"
      >
        <Row
          name="Claude"
          ready={row.status === 'Ready'}
          detail={row.detail}
          status={row.status === 'Sign in' && signIn ? signIn : row.status}
        />
        <Row name="Phone" ready={paired} status={paired ? 'Paired' : (pair ?? 'Pair')} />
        <Row
          name="Folder"
          ready
          detail={folder ?? 'Talos uses the agent folder on your computer.'}
          status="Automatic"
        />
      </ul>
      <Button disabled={row.status !== 'Ready' || busy} onClick={onStart}>
        {busy ? 'Starting…' : 'Start'}
      </Button>
    </>
  )
}
