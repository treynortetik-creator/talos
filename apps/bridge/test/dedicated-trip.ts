import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { loadExampleConfig } from '@talos-app/testkit'

export function withTrip(c: ReturnType<typeof loadExampleConfig>) {
  const trip = {
    id: 'trip',
    name: 'Trip',
    kind: 'fixed',
    order: 5,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
    session: 'dedicated',
  }
  return { ...c, threads: [...c.threads, trip], dedicated: { enabled: true } } as typeof c
}
export const TRIP_SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
export function writeTrip(home: string, entry: Record<string, unknown>, heartbeat = Date.now(), readsControl = false) {
  const trip = {
    state: 'live',
    session_id: TRIP_SESSION,
    tmux: 't-trip',
    pane_pid: 0,
    cwd: home,
    error: null,
    ...entry,
  }
  const supervisor = {
    pid: 1,
    heartbeat_at: new Date(heartbeat).toISOString(),
    workers_supported: true,
    ...(readsControl ? { reads_control: true } : {}),
  }
  writeFileSync(join(home, 'workers.json'), JSON.stringify({ v: 1, supervisor, threads: { trip } }))
}
