// What a session declares about the permission relay at start, and what it records (#2073).
/**
 * What a session tells Claude Code about the relay at start, and what it records (markDeclared) so status can tell a switch that
 * needs a restart. Only a terminal Main is the channel Claude Code sends permission prompts to, and only when it declared
 * `claude/channel/permission` at start. A worker relays no prompts. SDK Main's own cards come through the hub (canUseTool → a
 * `perm` line with sdk: true → hookEnabled), which follows the switch live: a restart changes nothing there, so nothing is
 * recorded and no restart is ever asked for (#2073).
 */
export function startDeclaration(o: { worker: boolean; mainSdk: boolean; relayOn: boolean }): {
  declare: boolean
  record?: boolean
} {
  if (o.worker || o.mainSdk) return { declare: false }
  return { declare: o.relayOn, record: o.relayOn }
}

/**
 * What status.json says was declared. SDK Main declares nothing, so its file leaves the field out: `true` would be untrue, and
 * `false` would ask for a restart that changes nothing (#2076). A terminal Main declares what it has configured, so that stands
 * in for the moment before server.ts records it.
 */
export function statusDeclaredField(
  relay: { declared: boolean | undefined; configured: boolean },
  mainSdk: boolean | undefined,
): { permission_relay_declared?: boolean } {
  if (relay.declared === undefined && mainSdk) return {}
  return { permission_relay_declared: relay.declared ?? relay.configured }
}
