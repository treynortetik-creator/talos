import { useEffect, useState } from 'react'
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { getShell } from '../../lib/native/shell.ts'
import { onOwnServer } from '../../lib/ownServer.ts'

export const SERVER_DOWN = "Your Talos server doesn't answer."
export const MOVE_ON_MAC =
  'Check your internet first. If your Talos server is gone for good, open Talos on your Mac to move to another one.'

/** The Mac app has its own check and button, including when the page cannot load. */
export function useServerHint(coldStart?: number) {
  const socket = useConnectionMeta((m) => m.serverHintAt)
  const at = getShell() || onOwnServer() ? undefined : (coldStart ?? socket)
  const [elapsed, setElapsed] = useState<number>()
  useEffect(() => {
    if (at === undefined || at <= Date.now()) return
    const timer = setTimeout(() => setElapsed(at), at - Date.now())
    return () => clearTimeout(timer)
  }, [at])
  return at !== undefined && (elapsed === at || at <= Date.now()) && navigator.onLine
}
