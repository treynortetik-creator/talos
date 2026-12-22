// The synced config in core_state: this build's parse of it, and the same config as the Mac sent it (#1945). Both sealed.
import type { AgentConfigT } from '@talos-app/protocol'
import type Database from 'better-sqlite3'
import type { CryptoService } from '../services.ts'
import { openJson, sealJson } from './crypto.ts'

function read<T>(db: Database.Database, crypto: CryptoService, key: 'config' | 'config_sent'): T | null {
  const r = db.prepare('select value from core_state where key = ?').get(key) as { value: Buffer } | undefined
  return r ? openJson<T>(crypto, r.value, `core_state:${key}`) : null
}

export const readConfig = (db: Database.Database, crypto: CryptoService) => read<AgentConfigT>(db, crypto, 'config')

export function writeConfig(db: Database.Database, crypto: CryptoService, config: AgentConfigT, sent: object): void {
  const put = db.prepare('insert or replace into core_state (key, value) values (?, ?)')
  db.transaction(() => {
    put.run('config', sealJson(crypto, config, 'core_state:config'))
    put.run('config_sent', sealJson(crypto, sent, 'core_state:config_sent'))
  })()
}

/**
 * The stored config as the Mac sent it. Null when there is none for the config in use: an older build of this relay writes only
 * `config`, so a copy with another rev is left over from before it ran.
 */
export function readSentConfig(db: Database.Database, crypto: CryptoService): object | null {
  const sent = read<{ rev?: unknown }>(db, crypto, 'config_sent')
  return sent && sent.rev === readConfig(db, crypto)?.rev ? sent : null
}
