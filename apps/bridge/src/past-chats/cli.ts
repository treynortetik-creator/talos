// `talos-app chats list --json` and `talos-app chats add <id>...`: what the Mac app's setup screen runs for "Bring in past chats".
// Owner only: the terminal gate (talos.ts), and never from inside a Claude session, even one that made itself a terminal.

import { appManagedDir } from '../app-managed.ts'
import type { CliIO } from '../cli-main.ts'
import { type BridgeEnv, paths } from '../config.ts'
import { ConfigFile } from '../config-file.ts'
import { openHistory } from '../history-store.ts'
import { readSupervisorConfig } from '../supervisor/main-config.ts'
import { SETTINGS_LOCKED } from '../trust.ts'
import { addChats } from './add.ts'
import { type ChatPlaces, findChats } from './list.ts'
import { withAddLock } from './lock.ts'

export async function cmdChats(args: string[], io: CliIO, env: BridgeEnv, raw: NodeJS.ProcessEnv): Promise<number> {
  const [sub, ...ids] = args
  if (raw.CLAUDECODE || raw.TALOS_APP_WORKER_NONCE) {
    io.err("Past chats are chosen by the owner, in Talos's own setup window. An agent can't do it.")
    return 1
  }
  const main = readSupervisorConfig(env.home, env.userHome)
  const places: ChatPlaces = {
    userHome: env.userHome,
    configDir: ('error' in main ? undefined : main.env.CLAUDE_CONFIG_DIR) || raw.CLAUDE_CONFIG_DIR,
    agentDirs: ['error' in main ? undefined : main.agentDir, appManagedDir(env.userHome)],
    talosHome: env.home,
    now: Date.now(),
  }
  if (sub === 'list' && ids.length === 1 && ids[0] === '--json') {
    io.out(JSON.stringify({ chats: findChats(places).map(({ id, folder, at, title }) => ({ id, folder, at, title })) }))
    return 0
  }
  if (sub !== 'add' || ids.length === 0 || ids.some((id) => id.startsWith('-'))) {
    io.err('usage: talos-app chats list --json | add <id>...')
    return 2
  }
  const p = paths(env.home)
  const config = new ConfigFile(p.configJson, { log: { warn: () => {} } })
  return await withAddLock(env.home, () => {
    // the settings lock holds here too: a terminal can be faked, so it is not proof that the owner typed it
    if (config.load().settings_lock) {
      io.err(SETTINGS_LOCKED)
      return 1
    }
    const store = openHistory(p.historyDb)
    try {
      io.out(JSON.stringify(addChats(ids, places, config, store)))
      return 0
    } finally {
      store.close()
    }
  })
}
