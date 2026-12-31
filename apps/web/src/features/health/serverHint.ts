import { isTailnetAddress, isTailnetName } from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { readClientPlatform } from '../../lib/clientPlatform.ts'
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { getShell } from '../../lib/native/shell.ts'
import { onOwnServer } from '../../lib/ownServer.ts'

export const SERVER_DOWN = "Your Talos server doesn't answer."
const MOVE_ON_MAC =
  "Check your internet first. If your Talos server runs at Railway, sign in there and check your plan and payment. If it's gone for good, open Talos on your Mac to move to another one."
const CHECK_TAILSCALE = 'Check Tailscale on your phone, then check that your Mac is awake and running Talos.'

/** The Mac app has its own check and button, including when the page cannot load. */
export function useServerHint(unreachable: boolean, coldStart?: number) {
  const socket = useConnectionMeta((m) => m.serverHintAt)
  const local = getShell() || onOwnServer()
  const at = local ? undefined : (coldStart ?? socket)
  const [elapsed, setElapsed] = useState<number>()
  useEffect(() => {
    if (at === undefined || at <= Date.now()) return
    const timer = setTimeout(() => setElapsed(at), at - Date.now())
    return () => clearTimeout(timer)
  }, [at])
  if (local || !navigator.onLine || (!unreachable && at === undefined)) return
  const host = location.hostname
  if ((isTailnetName(host) || isTailnetAddress(host)) && readClientPlatform() !== 'desktop') return CHECK_TAILSCALE
  if (at !== undefined && (elapsed === at || at <= Date.now())) return MOVE_ON_MAC
}
