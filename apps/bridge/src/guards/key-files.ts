/** The bridge's signing keys: a session that read one could sign as the bridge. */
export const KEY_FILES = [
  'bridge.key',
  'bridge.key.next',
  'bridge.key.prev',
  // `talos-app join` (join-cli.ts): the key a --replace left (the old relay still trusts it) and the key an --undo set aside.
  'bridge.key.replaced',
  'bridge.key.undone',
]
/** Folders of private keys, whose files a name list cannot spell: `talos-app join`'s keys for servers that have not accepted them yet, one file per server. */
export const KEY_DIRS = ['join-keys']

/** The tools the owner added from the app: a header or env value in the list can be a key, so no session reads or writes it (the bridge and the supervisor read it from outside). */
export { MCP_ADDED_FILE } from '@talos-app/protocol'
