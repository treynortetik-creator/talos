// The Developer page (owner ruling 2026-11-15: "a full dev settings panel where you can toggle on and off all the specific settings
// you may or may not want"). One row per guard, each its own switch with one line on what it does; the page is drawn from this
// table, and each row's value lives in config.json `dev.<key>` (config.ts, settings-table.ts). A fresh install has every row at its
// default: the guards on. First slices: the thread fence, and the notes lookup for thread sessions (turning it off opens nothing). Later rows (thread command allow-list, privilege ceiling, hook-source seal,
// launch seal, key guard, restart limits, live-session cap, guards, screen tools' system areas, the personal-vault fence) are added
// here as they are built, each with its own row in the settings table.

export type DevRow = {
  /** The key under `dev` in config.json, and the settings path `dev.<key>`. */
  readonly key: 'thread_fence' | 'note_lookup'
  /** The switch's name on the page. */
  readonly title: string
  /** What it does when on, in one line. */
  readonly on: string
  /** What turning it off means, in one line. */
  readonly off: string
  /** A fresh install's value. */
  readonly default: boolean
  /** The row's value in Developer mode: the open setting. A row whose off opens nothing stays on. */
  readonly open: boolean
  /** When a change takes effect. */
  readonly when: string
}

export const DEV_ROWS: readonly DevRow[] = [
  {
    key: 'thread_fence',
    title: 'Thread fence',
    on: "A thread's own session and its sub-agents can't read or write the Talos home (your messages, keys, settings).",
    off: 'They get the same access the main session has, the Talos home included, and no more.',
    default: true,
    open: false,
    when: "at each thread session's next start",
  },
  {
    key: 'note_lookup',
    title: 'Notes that may matter',
    on: "When your message names someone or something you have a note about, a thread's own session is pointed at that note and can read it.",
    off: 'A thread session gets no such pointers; it can still read a note it is asked to open.',
    default: true,
    open: true, // turning it off opens nothing, so Developer mode leaves it on
    when: 'at the next message',
  },
]

/** The settings path of a developer row. */
export const devPath = (key: DevRow['key']): `dev.${DevRow['key']}` => `dev.${key}`

/**
 * The OS sandbox switch in Settings > Account ("Extra lock on protected files", config.json `os_sandbox`, docs/SECURITY.md "The OS sandbox"). It is
 * EXPERIMENTAL and off by default, and it does not stop everything: this is the one text the page, the agent's hint and `talos-app sandbox on` all say.
 */
export const OS_SANDBOX_TITLE = 'Extra lock on protected files (experimental)'
export const OS_SANDBOX_LEAD = "Experimental. It doesn't stop everything:"
export const OS_SANDBOX_LIMITS = [
  'a thread folder that contains the Talos code folder',
  'MCP servers added with "claude mcp add" (they are kept in ~/.claude.json, and are checked only when a session next starts)',
  'some newer Claude Code command settings and plugins',
  "a hook written in a project's own settings",
] as const
/** The help as plain lines: the lead, then one bullet each. */
export const osSandboxHelpLines = (): string[] => [OS_SANDBOX_LEAD, ...OS_SANDBOX_LIMITS.map((l) => `- ${l}`)]

/** What the lock does to Claude Code's web connectors: with it on, Main and every thread start with only the MCP servers Talos writes down. */
export const OS_SANDBOX_CONNECTORS =
  "With the lock on, Claude's web connectors (like Google Drive) aren't available to agents."
/** What the lock costs: the agent's commands are kept out of the login Keychain (the user's ~/Library/Keychains is denied for reading). */
export const OS_SANDBOX_KEYCHAIN =
  "With the extra lock on, your agent's commands can't use passwords saved in your Mac's keychain or your SSH keys (for example git or gh signed in through the keychain, or git over SSH). Token files still work."
/** The three limits on MCP servers that the owner accepted for the lock. */
export const OS_SANDBOX_MCP_LEAD = 'With the lock on, MCP servers have three limits:'
export const OS_SANDBOX_MCP_LIMITS = [
  "a plugin you switched on only in one project's own settings doesn't load its servers",
  "a project's own setting that approves all its servers is ignored (approve them in your own settings)",
  "a server you add while an agent is running waits for that agent's next restart",
] as const
/** What the Settings page shows and `talos-app sandbox on` says: the help lines, the connector note, then the MCP limits. */
export const osSandboxFullHelpLines = (platform: string): string[] => [
  ...osSandboxHelpLines(),
  OS_SANDBOX_CONNECTORS,
  // the Keychains rule is a Mac one: the line is said only where it applies
  ...(platform === 'darwin' ? [OS_SANDBOX_KEYCHAIN] : []),
  OS_SANDBOX_MCP_LEAD,
  ...OS_SANDBOX_MCP_LIMITS.map((l) => `- ${l}`),
]
