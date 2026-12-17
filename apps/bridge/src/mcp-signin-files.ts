// The files the MCP sign-in (and every other typed command for SDK Main) passes between the bridge and Main's host. They carry a pasted
// login address and a sign-in page address, so they live under run/ and are on the guards' never-name list (guards/rules.ts, through
// SUPERVISOR_NEVER): no tool or command of a session may read or write them, and the OS sandbox denies them both ways. The folder they sat
// in before (sdk-host-requests) is readable by a session.
export const MAIN_COMMAND_FILE = 'run/main-command'
export const MAIN_COMMAND_ANSWER_FILE = 'run/main-command-answer'
/** The host writes it: the servers that need a sign-in, by name and configured host, for one run of Main. Never an address. */
export const MCP_SIGNIN_NEEDS_FILE = 'run/mcp-signin-needs'
/** The thread runners write it: the servers each thread's session reported as needing a sign-in (names only). */
export const MCP_SIGNIN_THREAD_NEEDS_FILE = 'run/mcp-signin-thread-needs'
/** The bridge writes it: the (epoch, server) cards and (thread, server) notes it has posted, so a bridge restart does not post them again. */
export const MCP_SIGNIN_RAISED_FILE = 'run/mcp-signin-raised'
export const MCP_SIGNIN_NEVER = [
  MAIN_COMMAND_FILE,
  MAIN_COMMAND_ANSWER_FILE,
  MCP_SIGNIN_NEEDS_FILE,
  MCP_SIGNIN_THREAD_NEEDS_FILE,
  MCP_SIGNIN_RAISED_FILE,
] as const
/** What the Read tool is denied: each file, and the names a half-written one has (the request is staged under `<name>.<id>` first). */
export const MCP_SIGNIN_READ_DENIED = MCP_SIGNIN_NEVER.flatMap((f) => [f, `${f}.*`])
