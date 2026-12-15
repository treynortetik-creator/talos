// The `relay connect` row of `talos-app doctor`: only when this install is connected to update its relay.
import type { SecretStore } from '@talos-app/protocol'
import type { BridgeEnv } from '../config.ts'
import { openSecretStore } from '../secrets/store.ts'
import { connectionFileBroken, RAILWAY_SERVICE, railwayStore, readConnection, tokenAccountOf } from './files.ts'

/** `behind` rows say which command updates the relay now; this says whether it is `update` (connected) or `connect` (not yet). */
export const isConnected = (home: string): boolean => readConnection(home) !== undefined

export async function relayConnectRow(
  env: BridgeEnv,
  secrets?: SecretStore,
): Promise<{ level: 'ok' | 'warn'; detail: string } | undefined> {
  const conn = readConnection(env.home)
  const c = conn?.file
  if (!c)
    return connectionFileBroken(env.home)
      ? {
          level: 'warn',
          detail: `${env.home}/relay-connect.json is there but not readable, so talos-app relay connect refuses to replace it: remove the file, then run talos-app relay connect`,
        }
      : undefined
  const auto = `auto-update ${c.auto_update ? 'on' : 'off'}`
  if (c.via === 'app') return { level: 'ok', detail: `connected (set up by the Talos app), ${auto}` }
  try {
    const store = railwayStore(secrets ?? (await openSecretStore({ home: env.home })), env.home)
    if (!(await store.get(RAILWAY_SERVICE, tokenAccountOf(conn))))
      return {
        level: 'warn',
        detail: "the Railway token is missing from this computer's key store: run talos-app relay connect again",
      }
  } catch (e) {
    return {
      level: 'warn',
      detail: `the key store can't be read, so the Railway token can't be checked (${(e as Error).message})`,
    }
  }
  return { level: 'ok', detail: `connected (${c.kind ?? 'project'} token), ${auto}` }
}
