// A freeze of the live bridge leaves a line in bridge.log and, when it was long, a problem report (docs/ERRORS.md).
import { type LoopWatchSeams, reportLoopGap, watchEventLoop } from '@talos-app/protocol/event-loop-stall'
import type { BridgeContext } from '../context.ts'

/** Returns the stop. A superseded bridge still logs, but files nothing: the newer bridge owns the problem folder. */
export function watchBridgeLoop(
  ctx: Pick<BridgeContext, 'log' | 'problems' | 'superseded'>,
  seams?: LoopWatchSeams,
): () => void {
  return watchEventLoop(
    (gap) =>
      reportLoopGap(gap, {
        who: 'bridge',
        log: (level, msg, fields) => ctx.log[level](msg, fields),
        problem: (p) => {
          if (!ctx.superseded) ctx.problems?.recordError(p)
        },
      }),
    seams,
  )
}
