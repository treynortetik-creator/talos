// What the iPhone app adds to Hands-free. An app version that can carry a conversation has `TalosAudio.setConversation`;
// an older one refuses the microphone, so there the feature stays hidden.
import { useEffect, useState } from 'react'
import { readInterruption } from '../../lib/capacitorPlatform.ts'
import { isNativeShell, listenToPlugin, nativePlugin } from '../../lib/native.ts'
import type { AudioInterruption } from '../../lib/platform.ts'

type Plugin = NonNullable<Parameters<typeof listenToPlugin>[0]> & {
  setConversation?: (options: { open: boolean }) => Promise<unknown>
}

function plugin(scope: unknown): Plugin | null {
  const p = isNativeShell(scope) ? nativePlugin<Plugin>(scope, 'TalosAudio') : null
  return typeof p?.setConversation === 'function' ? p : null
}

export const handsfreeHere = (scope: unknown = globalThis): boolean => !isNativeShell(scope) || !!plugin(scope)

/** While a conversation is on screen: tells the app, and hears calls, Siri and lost headsets. Returns the way to end it. */
export function phoneAudio(hear: (e: AudioInterruption) => void, scope: unknown = globalThis): () => void {
  const p = plugin(scope)
  if (!p) return () => {}
  const open = (value: boolean) => void p.setConversation?.({ open: value }).catch(() => {})
  open(true)
  const off = listenToPlugin(p, 'interruption', (data) => {
    const e = readInterruption(data)
    if (e) hear(e)
  })
  return () => {
    off()
    open(false)
  }
}

/**
 * Why the conversation ended. A refused microphone asks the app at that moment: one that has not confirmed the Mac answers
 * with an error. With no answer the usual reason stays.
 */
export function useMicReason(problem: string | undefined, scope: unknown = globalThis) {
  const [unconfirmed, setUnconfirmed] = useState(false)
  useEffect(() => {
    let gone = false
    const asked = problem === 'mic' ? plugin(scope)?.setConversation?.({ open: false }) : undefined
    void asked?.catch(() => !gone && setUnconfirmed(true))
    return () => {
      gone = true
      setUnconfirmed(false)
    }
  }, [problem, scope])
  return problem === 'mic' && unconfirmed ? 'unverified' : problem
}
