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
