// Ported from t3code apps/server/src/orchestration-v2/CommandPolicy.ts (isSlashCommand from packages/shared/src/composerTrigger.ts), commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).

/** A message that only invokes a slash command, such as `/context all`, not a path like `/src/a.ts`. */
export function isSlashCommand(message: {
  readonly text: string
  readonly attachments: ReadonlyArray<unknown>
}): boolean {
  return message.attachments.length === 0 && /^\/[\w:-]+(?:\s|$)/u.test(message.text.trim())
}

export function isNativeMaintenanceCommand(message: {
  readonly text: string
  readonly attachments: ReadonlyArray<unknown>
}): boolean {
  return message.attachments.length === 0 && ['/compact', '/logout'].includes(message.text.trim().toLowerCase())
}
