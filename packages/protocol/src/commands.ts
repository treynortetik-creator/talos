// What a `talos commands` row may carry as effects and risk (the list itself is in apps/bridge/src/talos.ts).

export const COMMAND_EFFECTS = ['read', 'writes_home', 'writes_agent_dir', 'network', 'changes_app'] as const
export type CommandEffect = (typeof COMMAND_EFFECTS)[number]
/** `ask` means behind an approval card. */
export const COMMAND_RISKS = ['low', 'ask', 'high'] as const
export type CommandRisk = (typeof COMMAND_RISKS)[number]
