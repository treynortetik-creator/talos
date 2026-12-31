// The three recorders Main's message loop feeds (usage, context meter, per-turn tokens), built from the same few inputs.
import { join } from 'node:path'
import { realClock } from '../clock.ts'
import { MAIN_CONTEXT_FILE, mainSessionHome } from '../main-wake.ts'
import { SdkContextRecorder } from '../sdk-thread/context-meter.ts'
import { SdkUsageRecorder } from '../usage/sdk-usage-recorder.ts'
import { TokenLedger } from '../usage/token-ledger.ts'
import { createTurnUsageHook } from '../usage/turn-usage.ts'
import type { MainDeps } from './main-deps.ts'

/** Where Main's context meter file lives: the one place the recorder, the `/context` fit and the reader agree on. */
export const mainContextFile = (bridgeHome: string) => join(bridgeHome, MAIN_CONTEXT_FILE)

export function mainRecorders(bridgeHome: string, d: Pick<MainDeps, 'wallMs' | 'audit'>, closed: AbortSignal) {
  const deps = { home: mainSessionHome(bridgeHome), now: d.wallMs, audit: d.audit }
  return {
    usage: new SdkUsageRecorder({ ...deps, closed, clock: { ...realClock, now: deps.now } }),
    context: new SdkContextRecorder({
      home: bridgeHome,
      now: d.wallMs,
      file: () => mainContextFile(bridgeHome),
    }),
    turnUsage: createTurnUsageHook({ ...deps, ledger: new TokenLedger(deps) }),
  }
}
