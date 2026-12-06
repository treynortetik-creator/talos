import { ReadinessReport } from '@talos-app/protocol'
import type { BridgeEnv } from './config.ts'
import { readReadiness } from './readiness.ts'

const pending = new WeakMap<BridgeEnv, Promise<ReadinessReport>>()

/** Concurrent phones share the same no-prompt probe. The next refresh rechecks the computer. */
export function welcomeReport(env: BridgeEnv): Promise<ReadinessReport> {
  const current = pending.get(env)
  if (current) return current
  const request = readReadiness(env)
    .then((result) => ReadinessReport.parse(result))
    .finally(() => pending.delete(env))
  pending.set(env, request)
  return request
}
