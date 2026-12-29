import { readdirSync } from 'node:fs'

/** The bridge's signing keys: a session that read one could sign as the bridge. */
export const KEY_FILES = [
  'bridge.key',
  'bridge.key.next',
  'bridge.key.prev',
  // `talos-app join` (join-cli.ts): the key a --replace left (the old relay still trusts it) and the key an --undo set aside.
  'bridge.key.replaced',
  'bridge.key.undone',
]
/**
 * Folders of private keys, whose files a name list cannot spell: `talos-app join`'s keys for servers that have not accepted them yet, one
 * file per server; and all of the server inside the Mac app (own-server.ts): its data key, its certificate's key, its database.
 */
export const KEY_DIRS = ['join-keys', 'own-server']

/** The tools the owner added from the app: a header or env value in the list can be a key, so no session reads or writes it (the bridge and the supervisor read it from outside). */
export { MCP_ADDED_FILE } from '@talos-app/protocol/guard-files'

/**
 * What the bridge asks the Mac app about a dropped folder (files/folder-drop.ts), and the folder of the answer and the copy: a forged one
 * would name another copy.
 */
export const FOLDER_DROP_PASS = ['folder-drop-request.json', 'folder-drops']

/**
 * What an earlier Talos left here, put aside in one folder with its date: its keys, devices and messages lie in it (scripts/unpack-folders.py,
 * the Mac app's OldRelayLeftovers.swift). The Swift twin is OsSandbox.swift `oldFolders`.
 */
export const OLD_FOLDER = 'app-old-'
/** The ones that are there now, by name. Real folders only: nothing puts a link there, and a rule for one would close what it leads to. */
export function oldFolders(home: string): string[] {
  try {
    return readdirSync(home, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.toLowerCase().startsWith(OLD_FOLDER))
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

/** Names no command reaches by any spelling, and nothing in them: the secret store, the keys that wait for a server, a folder drop under way. */
export const PRIVATE_NAMES = ['secrets', ...KEY_DIRS, ...FOLDER_DROP_PASS]

/** Files that programs keep keys and sign-ins in, by name, wherever they lie. Not `.key`: Keynote saves that. */
export const SIGN_IN_FILE =
  /^(?:.*\.env|\.env\..*|\.envrc|[._]netrc|\.npmrc|\.yarnrc\.yml|\.pypirc|\.pgpass|\.my\.cnf|\.git-credentials|\.dockercfg|\.htpasswd|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:pem|p8|p12|pfx|ppk))$/i
