// Adapted from t3code apps/web/src/components/settings/ConnectionDiagnosisDetails.tsx, commit a154aa71.
// MIT, Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md for the permission notice.
import type { HealthStatusT } from '@talos-app/protocol'
import { useState } from 'react'
import type { ConnectionState } from '../../lib/client.ts'
import { hostSteps, hostWords, useHost } from '../../lib/hostWords.ts'
import { Button } from '../../ui/index.ts'
import { diagnosticsText } from './diagnostics.ts'
import { gatherDiagnostics } from './gather.ts'
import { healthRows } from './rows.ts'

type Result = 'Connected' | 'Failed' | 'Key refused' | 'Unknown'
const MARK: Record<Result, string> = { Connected: '✓', Failed: '✕', 'Key refused': '✕', Unknown: '–' }

export const CHECK_SERVER = 'Check your internet connection and that your Talos server is running.'

export function ConnectionDiagnosis({
  connection,
  status,
  step,
  onRetry,
}: {
  connection: ConnectionState
  status?: HealthStatusT | null
  step: string
  onRetry: () => void
}) {
  const host = useHost()
  const [copy, setCopy] = useState('')
  const hops: [string, Result][] = [
    [
      'This device → Talos server',
      connection === 'connecting' ? 'Unknown' : connection === 'online' ? 'Connected' : 'Failed',
    ],
    [
      `Talos server → ${hostWords(host).computer}`,
      connection !== 'online'
        ? 'Unknown'
        : status?.bridge.online
          ? 'Connected'
          : status?.bridge.auth_refused_at
            ? 'Key refused'
            : 'Failed',
    ],
  ]
  const keyDetail = hops.some(([, result]) => result === 'Key refused') ? hostSteps(host).keyDetail : null
  const facts = gatherDiagnostics({
    rows: status
      ? healthRows(status, { scheduler: undefined, host }).filter((r) => r.id === 'bridge' || r.id === 'relay')
      : [],
    at: status?.at ?? null,
    relay: status?.relay.version ?? null,
    notes: [],
  })
  async function copyFacts() {
    try {
      await navigator.clipboard.writeText(
        [
          hops.map(([label, result]) => `${label}: ${result}`).join('\n'),
          step,
          ...(keyDetail ? [keyDetail] : []),
          diagnosticsText(facts),
        ].join('\n\n'),
      )
      setCopy('Diagnostics copied.')
    } catch {
      setCopy("Couldn't copy diagnostics.")
    }
  }
  return (
    <div className="grid w-full gap-4 border-t border-line pt-4 text-left text-sm">
      <ol aria-label="Connection hops" className="m-0 grid list-none gap-1 p-0">
        {hops.map(([label, result]) => (
          <li
            key={label}
            className={`flex items-baseline gap-2 ${result === 'Failed' || result === 'Key refused' ? 'text-danger' : 'text-text-2'}`}
          >
            <span aria-hidden="true" className="w-3 shrink-0 text-center">
              {MARK[result]}
            </span>
            <span className="flex-1">{label}</span>
            <span>{result}</span>
          </li>
        ))}
      </ol>
      <div>
        <h2 className="m-0 text-sm font-semibold">What to try</h2>
        <p className="m-0 text-text-2">{step}</p>
        {keyDetail && (
          <details>
            <summary>Send this to whoever runs your server</summary>
            <p>{keyDetail}</p>
          </details>
        )}
      </div>
      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 font-mono text-xs">
        <dt>App</dt>
        <dd>{facts.app}</dd>
        <dt>Protocol</dt>
        <dd>v{facts.protocol}</dd>
        {facts.relay && (
          <>
            <dt>Server</dt>
            <dd>{facts.relay}</dd>
          </>
        )}
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={onRetry}>
          Retry now
        </Button>
        <Button variant="outline" onClick={copyFacts}>
          Copy diagnostics
        </Button>
      </div>
      {copy && (
        <p role="status" className="m-0">
          {copy}
        </p>
      )}
    </div>
  )
}
