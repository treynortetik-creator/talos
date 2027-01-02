// A chat's permission mode can also change outside Talos: in the Claude app, when Remote Control is on. Claude Code then reports the new one
// (a `status` message), and the owner gets one line about it. Plan is no such change: the agent goes in and out of it by itself.

/** What the chat may do now, by Claude Code's own mode. One that is not here is not told. */
const MAY: Readonly<Record<string, string>> = {
  default: 'It now checks with you before it changes anything.',
  acceptEdits: 'It can now make, change and delete files in its folder without asking you.',
  auto: 'It now does everyday work on its own and asks you about anything risky.',
  bypassPermissions: 'It now asks you almost nothing.',
}

/** The mode it ran in before, when `now` is a change; `plan` keeps the mode that a plan interrupted. A chat that began in plan had none: its plan was approved. */
export function changedFrom(plan: { before?: string }, was: string | undefined, now: string): string | undefined {
  if (now === 'plan') {
    if (was !== 'plan' && was !== undefined) plan.before = was
    return undefined
  }
  const from = was === 'plan' ? plan.before : was
  delete plan.before
  return from === now ? undefined : from
}

export function outsideModeLine(mode: string, main: boolean): string | undefined {
  const may = Object.hasOwn(MAY, mode) ? MAY[mode] : undefined
  if (may === undefined) return undefined
  const back = main ? 'tell your agent here' : 'open this chat’s menu and choose Permissions'
  return `This chat’s permissions were changed outside Talos. ${may} This lasts until the chat stops or restarts. To change it back, ${back}.`
}
