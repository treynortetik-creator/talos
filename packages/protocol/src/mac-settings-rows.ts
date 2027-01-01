// Every row of the "This Mac" group in Settings (one Settings on the Mac): the one list the web page draws its search and
// its tabs from, and the Mac app is held against (the Swift NativeFixtureTests). Names and words
// only, never a value. A tab's rows are wholly the page's or wholly the Mac app's, so there is no seam while scrolling.
//
// One native part is not a tab: `agent_now` ("My agent now": state, Start, Stop, Restart, thread sessions, notices) stands in a
// fixed area at the top of the Agent tab, and the page's rows scroll below it, never under it. It has no rows here.
//
// A `page` row is one the page draws, reads and sets: its id is the `key` of `mac_settings_set`. A `native` row is drawn by
// the Mac app; the page knows its words (to search) and may only ask to show its tab, never read or change it. `press`: the
// Mac app accepts a change only right after a person's own press on that row (a real mouse or key press at the Mac; never page
// script), one set per press. The page marks it `data-talos-setting="<id>"`, never `data-talos-protected`, which cancels the
// click itself. VoiceOver, Voice Control and screen sharing get `needs_click` here and use the Mac's own settings window.
//
// The Mac app always draws every listed native row, on every Mac: one that does not apply there (`slack_key`,
// `copy_join_command`, `connect_this_mac`) says in a line why it is not available. The page is never told which are.
//
// Voice and devices are not listed: they are already on the web.

export const MAC_SETTINGS_TABS = [
  { id: 'general', title: 'General', draw: 'page' },
  { id: 'agent', title: 'Agent', draw: 'page' },
  { id: 'accounts', title: 'Accounts', draw: 'native' },
  { id: 'permissions', title: 'Permissions', draw: 'native' },
  { id: 'setup', title: 'Setup', draw: 'native' },
] as const
export type MacSettingsTabId = (typeof MAC_SETTINGS_TABS)[number]['id']

/** What `mac_settings_open` may name: the parts the Mac app draws, `agent_now` and then its three tabs. */
export const MAC_SETTINGS_SECTIONS = ['agent_now', 'accounts', 'permissions', 'setup'] as const

/** The page rows that are a switch: `value` is a boolean. */
export const MAC_SETTING_SWITCH_KEYS = [
  'open_at_login',
  'open_window_at_launch',
  'show_in_dock',
  'auto_update',
  'character_show',
  'character_wander',
  'character_replies',
  'character_seasonal',
  'start_session_on_launch',
  'auto_restart',
  'keep_working',
  'reply_banners',
  'open_terminal_on_dialog',
  'unstick_main',
  'sdk_default',
  'own_check',
] as const
/** `value` of `character_size`, as the Mac app stores it. */
export const MAC_CHARACTER_SIZES = ['standard', 'mini'] as const
/** `value` of `quit_shortcut`: hold ⌘Q (or press it twice), only press it twice, or one press as in any other app. */
export const MAC_QUIT_SHORTCUTS = ['hold', 'twice', 'once'] as const
/** Every `key` of `mac_settings_set`: the switches, sleep, what ⌘Q asks for, the character's size, and the thread for problem notices. */
export const MAC_SETTING_KEYS = [
  ...MAC_SETTING_SWITCH_KEYS,
  'keep_awake_on_ac',
  'quit_shortcut',
  'character_size',
  'notify_thread',
] as const
export type MacSettingKey = (typeof MAC_SETTING_KEYS)[number]

export type MacSettingsRow = {
  tab: MacSettingsTabId
  /** A plain group name inside the tab, when the tab has one. */
  group?: string
  title: string
  /** One short line under the title, or empty. */
  explanation: string
  /** Extra words search finds the row by, lower case. The title and explanation are searched too. */
  words: readonly string[]
} & ({ id: MacSettingKey; draw: 'page'; press: boolean } | { id: string; draw: 'native' })

const page = (
  id: MacSettingKey,
  tab: MacSettingsTabId,
  title: string,
  explanation: string,
  words: string[],
  more: { press?: boolean; group?: string } = {},
): MacSettingsRow => ({ id, tab, draw: 'page', press: false, title, explanation, words, ...more })
const native = (
  id: string,
  tab: MacSettingsTabId,
  title: string,
  explanation: string,
  words: string[],
): MacSettingsRow => ({ id, tab, draw: 'native', title, explanation, words })

const press = { press: true }
const character = { group: 'Character' }

/** In the order each tab shows them. */
export const MAC_SETTINGS_ROWS: readonly MacSettingsRow[] = [
  page('open_at_login', 'general', 'Open Talos when I log in', '', ['startup', 'login', 'boot'], press),
  page('open_window_at_launch', 'general', 'Open the Talos window when Talos starts', '', ['startup', 'launch']),
  page('show_in_dock', 'general', 'Show Talos in the Dock', '', ['icon', 'menu bar']),
  // the line under it says what the choice does, in the page's words (apps/web thismac/words.ts)
  page('quit_shortcut', 'general', 'Quit with ⌘Q', '', ['close', 'command q', 'hold', 'press twice', 'at once']),
  page('keep_awake_on_ac', 'general', 'Keep my Mac awake', '', [
    'sleep',
    'power',
    'battery',
    'plugged in',
    'only while your agent works',
  ]),
  page(
    'auto_update',
    'general',
    'Automatic updates',
    'Installs new versions. A busy agent gets three minutes, then it is interrupted.',
    ['upgrade', 'version'],
    press,
  ),
  page('character_show', 'general', 'Show the Talos character', '', ['companion', 'figure', 'mascot'], character),
  page('character_wander', 'general', 'Let it wander', '', ['walk', 'move', 'companion'], character),
  page('character_size', 'general', 'Size', '', ['small', 'big', 'companion'], character),
  page('character_replies', 'general', 'It brings me new replies', '', ['bubble', 'companion'], character),
  page('character_seasonal', 'general', 'Seasonal looks', '', ['holiday', 'christmas', 'companion'], character),

  page(
    'start_session_on_launch',
    'agent',
    'Start my agent when Talos opens',
    'Off still reconnects to your agent if it is already running.',
    ['startup', 'launch'],
    press,
  ),
  page('auto_restart', 'agent', 'Restart it if it stops by itself', '', ['crash', 'recover'], press),
  // locked while the agent runs, thread agents run, or both: a lock code for each (native.ts MAC_SETTING_LOCKS)
  page('keep_working', 'agent', 'Keep it working when I quit Talos', '', ['close', 'background', 'quit'], press),
  page('notify_thread', 'agent', 'Tell me about problems in', 'The thread that hears when your agent keeps crashing.', [
    'notices',
    'errors',
    'crash',
  ]),
  page(
    'reply_banners',
    'agent',
    'Also show reply banners with the Talos character',
    "Off: the character's bubble replaces the banner when it can show the reply.",
    ['notifications', 'bubble'],
  ),
  page('open_terminal_on_dialog', 'agent', "Show my agent's screen when it needs me", '', [
    'question',
    'window',
    'popup',
  ]),
  page(
    'unstick_main',
    'agent',
    'Unstick my agent when it stops answering',
    'Presses Esc once and sends your message again when your agent hangs on it.',
    ['stuck', 'frozen', 'not replying'],
    press,
  ),
  page(
    'sdk_default',
    'agent',
    'Run my agent and threads without a window',
    'They run inside Talos. A busy one moves when it is done.',
    ['hidden', 'background'],
    press,
  ),
  page(
    'own_check',
    'agent',
    "Protect Talos's own settings",
    "Your agent is kept from changing Talos's switches and schedules by itself. You can still ask it to. A change here counts after your agent's next restart.",
    ['safety', 'guard', 'keys', 'schedules'],
    press,
  ),

  native('claude_account', 'accounts', 'Claude account', 'Your agent uses the Claude account you signed in with.', [
    'switch account',
    'sign in',
    'login',
  ]),
  native('connect_this_mac', 'accounts', 'Connect this Mac', 'So your phone can reach your agent through it.', [
    'sign in',
    'phone',
    'pair',
  ]),
  native('sign_out_window', 'accounts', 'Sign out of the Talos window', '', ['log out', 'logout']),
  native('disconnect_this_mac', 'accounts', 'Disconnect this Mac', '', ['forget', 'remove', 'unpair']),
  native('agent_copy', 'accounts', 'A copy of my agent', '', ['backup', 'back up', 'new mac', 'drive', 'restore']),

  native('permission_mode', 'permissions', 'How much my agent asks before it acts', '', [
    'approve',
    'approval',
    'auto',
    'bypass',
    'ask me',
  ]),
  native('notifications', 'permissions', 'Notifications', '', ['banners', 'alerts']),
  native('files_and_folders', 'permissions', 'Files and folders', '', ['desktop', 'documents', 'downloads']),
  native(
    'protected_files',
    'permissions',
    'Messages and protected files',
    'Lets your agent read your Messages and other protected files.',
    ['full disk access', 'imessage'],
  ),
  native('screen', 'permissions', 'See and use the screen', '', [
    'mouse',
    'keyboard',
    'screen recording',
    'accessibility',
  ]),
  native('screen_any_app', 'permissions', 'Let my agent use any app', '', ['control', 'screen']),
  native('allowed_apps', 'permissions', 'Apps my agent may use', '', ['control', 'remove app']),
  native('screen_test', 'permissions', 'Test screen control', '', ['check', 'screen']),
  native(
    'other_apps',
    'permissions',
    'Work in other apps',
    'Lets your agent work in Mail, Calendar, Finder and other apps.',
    ['automation'],
  ),
  native('microphone', 'permissions', 'Microphone', 'Only for when your agent records something.', ['mic', 'record']),
  native('camera', 'permissions', 'Camera', 'Anything your agent captures.', ['video', 'picture']),
  native('contacts', 'permissions', 'Contacts', 'Looking people up.', ['people', 'address book']),
  native('photos', 'permissions', 'Photos', 'Reading your photo library.', ['pictures', 'library']),
  native('music_library', 'permissions', 'Music library', 'Reading your music library.', ['songs']),
  native('network_folders', 'permissions', 'Network folders', 'Files on network shares.', [
    'shared drive',
    'server disk',
  ]),
  native('cloud_folders', 'permissions', 'Cloud folders', 'iCloud Drive and other cloud folders.', [
    'icloud',
    'dropbox',
  ]),
  native('other_apps_data', 'permissions', "Other apps' data", "Other apps' data folders.", ['library']),
  native('check_permissions', 'permissions', 'Check again', 'Look again at what your Mac allows.', ['refresh']),

  native('start_command', 'setup', 'Command that starts my agent', '', ['launch', 'arguments']),
  native('import_command', 'setup', 'Import my start command', '', ['launch', 'existing']),
  native('take_over', 'setup', 'Take over a running agent', '', ['adopt', 'existing']),
  native('agent_folder', 'setup', "My agent's folder", '', ['directory', 'location']),
  native('agent_host', 'setup', 'Where my agent runs', '', ['terminal', 'background']),
  native('auto_confirm_restart', 'setup', "Answer Claude's start-up question for me", '', [
    'restart',
    'confirm',
    'enter',
  ]),
  native('server_address', 'setup', 'Talos server address', '', ['url', 'connection']),
  native('join_server', 'setup', 'Join a server', '', ['invite', 'full app']),
  native('talos_app_command', 'setup', 'talos-app command', '', ['cli', 'connect']),
  native('connect_by_command', 'setup', 'Connect by command', '', ['sign in', 'terminal']),
  native('slack_key', 'setup', 'Slack key', '', ['slack bot']),
  native('quick_message_shortcut', 'setup', 'Quick message shortcut', 'Write to your agent from any app.', [
    'hotkey',
    'keyboard',
  ]),
  native(
    'screenshot_shortcut',
    'setup',
    'Screenshot shortcut',
    'Pick part of your screen. It lands in your last thread.',
    ['hotkey', 'capture'],
  ),
  native('agent_screen', 'setup', "Show my agent's screen", '', ['terminal', 'window']),
  native('problem_report', 'setup', 'Problem report', '', ['logs', 'errors', 'bug']),
  native('settings_file', 'setup', 'Settings file', '', ['config', 'files']),
  native('app_log', 'setup', "Mac app's log", '', ['logs', 'files']),
  native('copy_terminal_command', 'setup', 'Copy the terminal command', '', ['terminal']),
  native('copy_join_command', 'setup', 'Copy the command to join my agent', '', ['terminal', 'attach']),
  native('version', 'setup', 'Version', '', ['build', 'about']),
  native(
    'remove_talos',
    'setup',
    'Remove Talos from this Mac',
    "Stops your agent and all that starts by itself. Your agent's things stay.",
    ['uninstall', 'delete', 'trash'],
  ),
]
