// Ported from t3code apps/server/src/orchestration-v2/CommandPolicy.ts (isSlashCommand from packages/shared/src/composerTrigger.ts), commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).

/** A message that only invokes a slash command, such as `/context all`, not a path like `/src/a.ts`. */
export function isSlashCommand(text: string): boolean {
  return /^\/[\w:-]+(?:\s|$)/u.test(text.trim())
}

export function isNativeMaintenanceCommand(text: string): boolean {
  return ['/compact', '/logout'].includes(text.trim().toLowerCase())
}
