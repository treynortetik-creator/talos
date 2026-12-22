// The module handlers of one app frame, run in turn (moved out of hub.ts, unchanged).
import type { Frame } from '@talos-app/protocol'
import type { AppFrameContext } from '../services.ts'
import { errName } from './hub-helpers.ts'
import { type AppConn, type AppHandler, FrameRejected, type HubDeps } from './hub-types.ts'

export async function runHandlers(
  hs: AppHandler[] | undefined,
  a: AppConn,
  frame: Frame,
  raw: Record<string, unknown>,
  strict: boolean,
  reply: AppFrameContext['reply'],
  log: HubDeps['log'],
): Promise<boolean | FrameRejected | 'skipped'> {
  if (!hs) return true
  let ok = true
  let skipped = false
  const ctx: AppFrameContext = {
    socketId: a.id,
    deviceId: a.deviceId,
    raw,
    reply,
    skipStore: () => {
      skipped = true
    },
  }
  for (const h of hs) {
    try {
      await h(frame as never, ctx)
    } catch (e) {
      if (strict && e instanceof FrameRejected) return e
      log.error({ err: errName(e), type: frame.type }, 'app frame handler failed')
      if (strict) ok = false
    }
  }
  return ok && skipped ? 'skipped' : ok
}
