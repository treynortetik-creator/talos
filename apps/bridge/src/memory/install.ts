// Wires the memory browser into the bridge: one call from bridge.ts. Off until `talos-app memory
// init`; the service is still installed (and `memory/1` advertised) so the app can say "turn it on at your Mac".
import type { BridgeContext } from '../context.ts'
import { INDEX_RECHECK_MS, refreshIndexInPieces } from './reflex.ts'
import { MemoryBrowser } from './service.ts'

export function installMemory(ctx: BridgeContext, opts: { watch?: boolean } = {}): () => void {
  const svc = new MemoryBrowser({
    home: ctx.env.home,
    clock: ctx.clock,
    log: ctx.log,
    watches: ctx.watches,
    switchOn: () => ctx.config.config.memory_browser,
    watch: opts.watch ?? process.env.TALOS_APP_MEMORY_WATCH !== '0',
  })
  if (!svc.available) return () => {}
  ctx.memory = svc
  // the name index the notes reflex reads is brought in line at start and then on a timer, so a terminal session's hook (which only
  // reads the file) finds one too (issue 2057); a lookup does the same lazily for a bridge that never installs the browser
  let busy = false
  let stopped = false
  const refresh = async () => {
    if (busy) return
    busy = true
    await refreshIndexInPieces(ctx, () => stopped).finally(() => {
      busy = false
    })
  }
  const first = setTimeout(refresh, 0)
  const every = setInterval(refresh, INDEX_RECHECK_MS + 5000)
  first.unref?.()
  every.unref?.()
  return () => {
    stopped = true
    clearTimeout(first)
    clearInterval(every)
    svc.stop()
  }
}
