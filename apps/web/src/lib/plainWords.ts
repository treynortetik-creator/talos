// The one list of everyday words for what the agent is doing and what it waits for. Talos is for people who do not write code,
// so nothing here is built from a call: no command, path, address, search pattern or tool name ever reaches the result. A
// name only picks one of the fixed phrases below. Pure, no React.

/** The phrase when nothing fits. The working line leaves it out: "is working…" already says it. */
export const WORKING = 'Working on it'

const USING_MAC = 'Using your Mac'
const READING_FILES = 'Reading files'
const CHANGING_FILES = 'Changing files'
const WEB_PAGE = 'Reading a web page'
const BROWSER = 'Using a web browser'
const SECOND_AGENT = 'Getting help from a second agent'
const PLANNING = 'Planning the next steps'
const OTHER_AGENT = 'Talking to another agent'
const MESSAGES = 'Reading messages'
const THREADS = 'Organizing your threads'
const SCHEDULED_JOB = 'Running a scheduled job'
const CARD = 'Preparing a card'
const CHANGE = 'Preparing a settings change'

const TOOLS: Record<string, string> = {
  Bash: USING_MAC,
  Read: READING_FILES,
  Grep: READING_FILES,
  Glob: READING_FILES,
  NotebookRead: READING_FILES,
  LS: READING_FILES,
  Edit: CHANGING_FILES,
  Write: CHANGING_FILES,
  MultiEdit: CHANGING_FILES,
  NotebookEdit: CHANGING_FILES,
  WebSearch: 'Searching the web',
  WebFetch: WEB_PAGE,
  Task: SECOND_AGENT,
  Agent: SECOND_AGENT,
  TodoWrite: PLANNING,
  TaskCreate: PLANNING,
  TaskUpdate: PLANNING,
  TaskList: PLANNING,
  TaskGet: PLANNING,
  EnterPlanMode: PLANNING,
  ExitPlanMode: PLANNING,
}

/** Talos's own tools, by the name after `mcp__talos-app__`. One not listed here says the fallback. */
const TALOS_TOOLS: Record<string, string> = {
  app_result: 'Answering an app',
  app_show: 'Showing an app',
  archive_thread: THREADS,
  attach: 'Sending a file',
  browser_import_logins: 'Setting up a web browser',
  card: CARD,
  card_result: 'Reporting how it went',
  config_propose: CHANGE,
  create_thread: 'Starting a new thread',
  fleet_send: OTHER_AGENT,
  fleet_status: 'Checking on other agents',
  handoff: OTHER_AGENT,
  inbox_raw: 'Reading your inbox',
  inbox_triage: 'Sorting your inbox',
  job_steps: 'Noting how far the job is',
  library_pinned: 'Checking pinned files',
  list_apps: 'Checking your apps',
  list_threads: 'Looking at your threads',
  memory_lookup: 'Checking memory',
  memory_note_read: 'Checking memory',
  peer_send: OTHER_AGENT,
  permission_mode: 'Handling a permission setting',
  publish_page: 'Handling a shared page',
  share_page: 'Handling a shared page',
  widget_delete: 'Working on a list for you',
  widget_list: 'Looking at your lists',
  widget_save: 'Working on a list for you',
  read_inbound: MESSAGES,
  read_thread: MESSAGES,
  search_messages: MESSAGES,
  reply: 'Writing the reply',
  request_secret: 'Asking you for a password or key',
  restart_main: 'Looking at a restart',
  retry_attachment: 'Trying a file again',
  schedule_propose: 'Suggesting a schedule change',
  schedule_rerun: 'Running a scheduled job again',
  schedule_run_done: SCHEDULED_JOB,
  schedule_run_now: 'Running a scheduled job now',
  schedule_run_start: SCHEDULED_JOB,
  schedules_list: 'Checking your schedules',
  screen_apps: USING_MAC,
  screen_click: USING_MAC,
  screen_key: USING_MAC,
  screen_open_app: USING_MAC,
  screen_scroll: USING_MAC,
  screen_shot: USING_MAC,
  screen_type: USING_MAC,
  set_thread_instructions: 'Changing thread instructions',
  settings_read: 'Checking your settings',
  slack_reply: 'Writing a Slack reply',
  slack_whoami: 'Using a connected app',
  talos_help: 'Looking in Talos Help',
  thread_session: 'Looking after a thread',
  wake_me: 'Handling a reminder',
}

const own = <T>(table: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined

/** What a call of this tool is doing, as one of the fixed phrases. Sentence case, no full stop. */
export function toolPhrase(name: string): string {
  const direct = own(TOOLS, name)
  if (direct) return direct
  const [kind, server, ...rest] = name.split('__')
  if (kind !== 'mcp' || !server || rest.length === 0) return WORKING
  if (server === 'talos-app') return own(TALOS_TOOLS, rest.join('__')) ?? WORKING
  if (server === 'computer-use') return USING_MAC
  if (/browser|chrome|playwright/i.test(server)) return BROWSER
  return 'Using a connected app'
}

/**
 * Why a session needs the owner, for each label a supervisor writes in `needs_you.kind` (the Mac's dialog and prompt names, and
 * the ones for a message held back). Reads after "Needs you at the Mac". The usage limit and the screen Talos cannot type into
 * have sentences of their own (thread-sessions/words.ts).
 */
const NEEDS_YOU: Record<string, string> = {
  'sign in': 'to sign in',
  'login expired': 'to sign in',
  'trust this folder': 'to trust a folder',
  'folder trust': 'to trust a folder',
  'approve a project MCP server': 'to approve a connected app',
  'MCP server consent': 'to approve a connected app',
  'bypass permissions': 'to say whether Claude may work without asking you first',
  'bypass-permissions disclaimer': 'to say whether Claude may work without asking you first',
  'computer-use permissions': 'to close a screen control window',
  'development channels': 'to confirm a warning at start-up',
  'dev-channel warning': 'to confirm a warning at start-up',
  'an unknown question': 'to answer a question',
  'an account-switch question': 'to answer a question about your account',
  'conversation not found': 'because the earlier conversation is missing',
  'not answering': 'because it stopped answering',
  'unsent text': 'because unsent text is in the way',
  'left-over line': 'because unsent text is in the way',
  'no input box': 'because it is not ready for messages',
  'takeover check': 'to check it before it starts',
  'could not start': 'because it could not start',
  'no screen Talos knows': "because Talos can't read its screen",
}

/** The words for a known `needs_you.kind`; undefined for any other (its raw label is never shown). */
export function needsYouWhy(kind: string): string | undefined {
  return own(NEEDS_YOU, kind)
}
