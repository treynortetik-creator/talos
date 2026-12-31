// Fixtures for the native-shell JS bridge (packages/protocol/src/native.ts): one valid sample and the JSON Schema of every
// message, in packages/protocol/fixtures/native/messages.json. The native apps are built against this file, so a schema
// change must show up as a diff someone reads.
//
//   node scripts/native-fixtures.ts [--dir <fixtures dir>]            write the fixtures
//   node scripts/native-fixtures.ts --check [--dir <fixtures dir>]    exit 1 if the file differs from the schemas
//
// Also refuses (exit 1) when a sample does not pass its own schema, or a message that must be rejected is accepted.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAC_QUIT_SHORTCUTS,
  MAC_SETTING_SWITCH_KEYS,
  MAC_SETTINGS_ROWS,
} from '../packages/protocol/src/mac-settings-rows.ts'
import {
  MAC_SETTING_LOCKS,
  MAC_SETTING_NOTES,
  MAC_SETTING_REASONS,
  MacSettingsRowValue,
  NATIVE_TO_WEB,
  NativeToWeb,
  nativeJsonSchema,
  WEB_TO_NATIVE,
  WebToNative,
} from '../packages/protocol/src/native.ts'
import { STOCK_THEME_IDS } from '../packages/protocol/src/theme.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_DIR = join(root, 'packages/protocol/fixtures/native')

// ---- one Settings on the Mac: more than one sample per message, and what each side must refuse ----
const RECT = { x: 320, y: 140, width: 640, height: 600 }
const macSet = (key: string, value: unknown) => ({ type: 'mac_settings_set', req: 'r12', key, value })
const joinSheet = { type: 'mac_settings_open', section: 'setup', row: 'join_server', sheet: true }
const macOpen = {
  type: 'mac_settings_open',
  section: 'permissions',
  rect: RECT,
  theme: { mode: 'dark', name: 'talos' },
  text_size: 'default',
}
const macRow = (key: string, value: unknown, locked: string | null = null, note: string | null = null) => ({
  key,
  value,
  locked,
  note,
})
const macRows = (...rows: unknown[]) => ({ type: 'mac_settings', rev: 5, rows })
const macState = {
  type: 'mac_settings',
  rev: 4,
  rows: [
    macRow('open_at_login', true, null, 'login_needs_approval'),
    macRow('keep_working', true, 'locked_while_agent_and_threads_run'),
    macRow('sdk_default', false, 'not_available'),
    macRow('character_size', 'mini'),
    macRow('notify_thread', null),
  ],
}
const macResult = { type: 'mac_settings_result', req: 'r12', ok: true }

type Direction = 'web_to_native' | 'native_to_web'
const MAC_VALID: Array<[Direction, unknown]> = [
  ['web_to_native', { type: 'mac_settings_get' }],
  ...MAC_SETTING_SWITCH_KEYS.map((k): [Direction, unknown] => ['web_to_native', macSet(k, false)]),
  ['web_to_native', macSet('keep_awake_on_ac', false)],
  ['web_to_native', macSet('keep_awake_on_ac', 'working')],
  ['web_to_native', macSet('character_size', 'standard')],
  ['web_to_native', macSet('character_size', 'mini')],
  ...MAC_QUIT_SHORTCUTS.map((v): [Direction, unknown] => ['web_to_native', macSet('quit_shortcut', v)]),
  ['web_to_native', macSet('notify_thread', 'general')],
  ['web_to_native', macSet('notify_thread', null)],
  ['web_to_native', macOpen],
  ['web_to_native', joinSheet],
  ['web_to_native', { ...macOpen, section: 'accounts', rect: null, theme: { mode: 'light', name: 'paper' } }],
  ...STOCK_THEME_IDS.flatMap((name) =>
    ['light', 'dark'].map((mode): [Direction, unknown] => ['web_to_native', { ...macOpen, theme: { mode, name } }]),
  ),
  // a newer page's built-in theme: drawn as talos
  ['web_to_native', { ...macOpen, theme: { mode: 'dark', name: 'a-newer-theme' } }],
  ['web_to_native', { ...macOpen, section: 'setup', text_size: 'largest' }],
  ['native_to_web', macState],
  ['native_to_web', { type: 'mac_settings', rev: 0, rows: [] }],
  ...MAC_SETTING_LOCKS.map((lock): [Direction, unknown] => [
    'native_to_web',
    macRows(macRow('keep_working', true, lock)),
  ]),
  ...Object.entries(MAC_SETTING_NOTES).flatMap(([code, keys]) =>
    keys.map((key): [Direction, unknown] => ['native_to_web', macRows(macRow(key, true, null, code))]),
  ),
  ['web_to_native', { ...macOpen, section: 'agent_now' }],
  ['web_to_native', { ...macOpen, row: 'microphone' }],
  ['web_to_native', { ...macOpen, enter: true }],
  ['web_to_native', { ...macOpen, section: 'accounts', row: 'claude_account' }],
  ['web_to_native', { ...macOpen, section: 'setup', row: 'slack_key' }],
  // a newer page's row: the section opens with no highlight
  ['web_to_native', { ...macOpen, row: 'newer_row' }],
  ['native_to_web', macResult],
  ['native_to_web', { type: 'mac_agent_now', stopped: false }],
  ['native_to_web', { type: 'mac_agent_now', stopped: false, offers_another_server: true }],
  ['native_to_web', { type: 'mac_agent_now', stopped: false, asks_about_phone: true }],
  ...MAC_SETTING_REASONS.map((reason): [Direction, unknown] => ['native_to_web', { ...macResult, ok: false, reason }]),
]
const MAC_INVALID: Array<[Direction, string, unknown]> = [
  ['web_to_native', 'Join sheet with an address', { ...joinSheet, address: 'example.com' }],
  ['web_to_native', 'another row as a sheet', { ...joinSheet, row: 'server_address' }],
  ['web_to_native', 'get with a key', { type: 'mac_settings_get', key: 'open_at_login' }],
  ['web_to_native', 'set a native row', macSet('start_command', 'claude')],
  ['web_to_native', 'agent_now with a row of a tab', { ...macOpen, section: 'agent_now', row: 'agent_screen' }],
  ['web_to_native', 'set a native switch', macSet('screen_any_app', true)],
  ['web_to_native', 'set an unknown key', macSet('shell_command', true)],
  ['web_to_native', 'set a switch to text', macSet('open_at_login', 'true')],
  ['web_to_native', 'set a switch to a number', macSet('open_at_login', 1)],
  ['web_to_native', 'set a switch to null', macSet('auto_update', null)],
  ['web_to_native', 'set an unknown size', macSet('character_size', 'huge')],
  ['web_to_native', 'set an unknown way to quit', macSet('quit_shortcut', 'never')],
  ['web_to_native', 'set a hostile thread', macSet('notify_thread', '../x')],
  ['web_to_native', 'set the thread "all"', macSet('notify_thread', 'all')],
  ['web_to_native', 'set with an extra field', { ...macSet('open_at_login', true), pressed: true }],
  ['web_to_native', 'set without a value', { type: 'mac_settings_set', req: 'r12', key: 'open_at_login' }],
  ['web_to_native', 'set without a request id', { type: 'mac_settings_set', key: 'open_at_login', value: true }],
  ['web_to_native', 'set with a hostile request id', { ...macSet('open_at_login', true), req: 'has space' }],
  ['web_to_native', 'open a page tab', { ...macOpen, section: 'general' }],
  ['web_to_native', 'open an unknown section', { ...macOpen, section: 'files' }],
  ['web_to_native', 'open with a negative rect', { ...macOpen, rect: { ...RECT, x: -1 } }],
  ['web_to_native', 'open with a rect too big', { ...macOpen, rect: { ...RECT, width: 20_001 } }],
  ['web_to_native', 'open without a rect', { ...macOpen, rect: undefined }],
  ['web_to_native', 'open with a system theme', { ...macOpen, theme: { mode: 'system', name: 'talos' } }],
  ['web_to_native', 'open with theme colours', { ...macOpen, theme: { ...macOpen.theme, bg: '#000000' } }],
  ['web_to_native', 'open with a hostile theme name', { ...macOpen, theme: { mode: 'dark', name: '../x' } }],
  ['web_to_native', 'open with an unknown text size', { ...macOpen, text_size: 'huge' }],
  ['web_to_native', 'open with an extra field', { ...macOpen, url: 'https://example.com' }],
  ['web_to_native', 'open a page row', { ...macOpen, row: 'open_at_login' }],
  ['web_to_native', 'open an ill-formed row', { ...macOpen, row: '../x' }],
  ['web_to_native', 'open a row that is not text', { ...macOpen, row: 1 }],
  ['web_to_native', 'open an unknown row while hidden', { ...macOpen, rect: null, row: 'newer_row' }],
  ['web_to_native', 'open a row of another section', { ...macOpen, row: 'slack_key' }],
  ['web_to_native', 'open a row while hidden', { ...macOpen, rect: null, row: 'microphone' }],
  ['web_to_native', 'enter while hidden', { ...macOpen, rect: null, enter: true }],
  ['web_to_native', 'enter that is not true', { ...macOpen, enter: false }],
  ['web_to_native', 'open with a null row', { ...macOpen, row: null }],
  ['native_to_web', 'state without a revision', { type: 'mac_settings', rows: [] }],
  ['native_to_web', 'state with a negative revision', { ...macState, rev: -1 }],
  ['native_to_web', 'state with rows that are not a list', { ...macState, rows: {} }],
  ['native_to_web', 'state with an extra field', { ...macState, server: 'https://example.com' }],
  // which native rows apply on this Mac is never told to the page
  ['native_to_web', 'state that says which rows are available', { ...macState, available: ['slack_key'] }],
  ['native_to_web', 'agent now too high', { type: 'mac_agent_now', stopped: false, height: 201 }],
  ['native_to_web', 'agent now without its state', { type: 'mac_agent_now' }],
  ['native_to_web', 'refusal without a reason', { ...macResult, ok: false }],
  ['native_to_web', 'success with a reason', { ...macResult, reason: 'needs_click' }],
  ['native_to_web', 'result with a reason that is not text', { ...macResult, ok: false, reason: 1 }],
  ['native_to_web', 'result with an extra field', { ...macResult, detail: 'x' }],
  ['native_to_web', 'result without a request id', { type: 'mac_settings_result', ok: true }],
]
/** What goes over in order (native.ts NativeMacSettingsSet): the list comes before the result, and `rev` grows with each change. */
const macList = (rev: number, value: boolean) => ({ type: 'mac_settings', rev, rows: [macRow('show_in_dock', value)] })
const macAsk = ['web_to_native', macSet('show_in_dock', true)] as const
const macSays = (message: unknown) => ['native_to_web', message] as const
const macFailed = { type: 'mac_settings_result', req: 'r12', ok: false, reason: 'could_not_save' }
const MAC_SEQUENCES: Array<[string, ReadonlyArray<readonly [Direction, unknown]>]> = [
  ['saved: the new value, then ok', [macAsk, macSays(macList(5, true)), macSays(macResult)]],
  [
    'the save fails after the new value showed: the old value, then the refusal',
    [macAsk, macSays(macList(5, true)), macSays(macList(6, false)), macSays(macFailed)],
  ],
  [
    'changed again before the answer: ok writes nothing over the newer list',
    [macAsk, macSays(macList(5, true)), macSays(macList(6, false)), macSays(macResult)],
  ],
  ['refused with nothing changed: no new list', [macAsk, macSays(macFailed)]],
]
/** Rows the page drops from an otherwise good `mac_settings` (the app never sends one). */
const MAC_DROPPED_ROWS: Array<[string, unknown]> = [
  ['a native row', macRow('server_address', 'https://example.com')],
  ['an unknown key', macRow('newer_row', true)],
  ['a wrong value type', macRow('open_at_login', 'yes')],
  ['no locked field', { key: 'open_at_login', value: true, note: null }],
  ['no note field', { key: 'open_at_login', value: true, locked: null }],
  ['a note that is not text', { ...macRow('open_at_login', true), note: 1 }],
]
/** Rows the page keeps with the note taken off (the app never sends one). */
const MAC_DROPPED_NOTES: Array<[string, ReturnType<typeof macRow>]> = [
  ['an unknown code', macRow('open_at_login', true, null, 'a_newer_note')],
  ['a code of another key', macRow('open_at_login', true, null, 'on_battery')],
  ['a code on a row with none', macRow('show_in_dock', true, null, 'after_reopen')],
  ['a code on a size', macRow('character_size', 'mini', null, 'character_snoozed')],
  ['a code on the thread', macRow('notify_thread', null, null, 'after_reopen')],
]
/** What a newer app may send and the page still reads: each row or message with what it is read as. */
const MAC_GENTLE_ROWS: Array<[string, unknown, ReturnType<typeof macRow>]> = [
  ['an extra field', { ...macRow('open_at_login', true), label: 'x' }, macRow('open_at_login', true)],
  ['an unknown lock', macRow('keep_working', true, 'a_newer_lock'), macRow('keep_working', true, 'not_available')],
]
const MAC_GENTLE_MESSAGES: Array<[string, unknown, unknown]> = [
  [
    'an unknown reason',
    { ...macResult, ok: false, reason: 'a_newer_reason' },
    { ...macResult, ok: false, reason: 'not_available' },
  ],
]

const SAMPLES: Record<string, Record<string, unknown>> = {
  mac_settings_get: { type: 'mac_settings_get' },
  mac_settings_set: macSet('keep_awake_on_ac', true),
  mac_settings_open: macOpen,
  mac_settings: macState,
  mac_settings_result: { ...macResult, ok: false, reason: 'needs_click' },
  mac_agent_now: {
    type: 'mac_agent_now',
    stopped: true,
    height: 96,
    network: {
      reason: 'Your network does not let Talos through.',
      ask: 'Please let this Mac reach talos.example.com on port 443, WebSocket included.',
    },
  },
  ready: { type: 'ready', shell_api: 1, features: ['notify', 'badge', 'haptic'], signed_in: false },
  notify: { type: 'notify', title: 'Talos', body: 'Your build finished.', navigate: '/t/general', tag: 'general' },
  badge: { type: 'badge', count: 3 },
  open_external: { type: 'open_external', url: 'https://example.com/page' },
  haptic: { type: 'haptic', kind: 'success' },
  threads: { type: 'threads', items: [{ id: 'general', name: 'General' }] },
  pair_status: { type: 'pair_status', state: 'waiting_pin' },
  terminal_view: { type: 'terminal_view', rect: { x: 240, y: 0, width: 880, height: 780 }, session: 'general' },
  terminal_resume: { type: 'terminal_resume', thread_id: 'general' },
  terminal_leave: { type: 'terminal_leave' },
  modal_view: { type: 'modal_view', rect: { x: 380, y: 120, width: 520, height: 420 } },
  controls_view: { type: 'controls_view', rects: [{ x: 900, y: 600, width: 60, height: 24 }] },
  pick_folder: { type: 'pick_folder', req: 'r12', start: '/Users/alex/Projects' },
  dropped_folder: { type: 'dropped_folder', req: 'r12' },
  shell_pane: { type: 'shell_pane', thread_id: 'general', rect: { x: 760, y: 420, width: 520, height: 360 } },
  shell_pane_close: { type: 'shell_pane_close', thread_id: 'general' },
  run_witness: {
    type: 'run_witness',
    thread_id: 'general',
    client_msg_id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V4',
    script_sha256: 'a'.repeat(64),
  },
  capture_ack: { type: 'capture_ack', req: 'r12', ok: false, reason: 'not_signed_in' },
  new_pair_code: { type: 'new_pair_code' },
  phone_question: { type: 'phone_question', connect: true },
  navigate: { type: 'navigate', path: '/t/general' },
  compose: { type: 'compose', thread_id: 'general', text: 'Hello from the shell.' },
  enroll_code: { type: 'enroll_code', code: '0123456789ABCDEFGHJKMNPQRS' },
  companion_state: {
    type: 'companion_state',
    link: 'online',
    mac_online: true,
    busy: false,
    needs: 1,
    working: 2,
    queued: 0,
    on_call: 0,
    unread: 3,
    failed: 0,
    rows: [
      { thread_id: 'general', state: 'needs_you' },
      { thread_id: 'daily', state: 'working' },
    ],
    last_reply: { thread_id: 'general', seq: 48123 },
    viewing: 'general',
    held: [{ thread_id: 'daily', seq: 7 }],
    replies_epoch: 2,
  },
  companion_reply: {
    type: 'companion_reply',
    req: 'r12',
    thread_id: 'general',
    text: 'Plain text here.',
    truncated: true,
  },
  companion_reply_request: { type: 'companion_reply_request', req: 'r12', thread_id: 'general' },
  companion_replies: { type: 'companion_replies', on: true, shown: [{ thread_id: 'general', seq: 7 }], epoch: 2 },
  notify_permission: { type: 'notify_permission', state: 'granted' },
  terminal_sessions: {
    type: 'terminal_sessions',
    items: [
      {
        id: 'main',
        name: 'Main',
        state: 'live',
        key: '1',
        panel: 'terminal',
        action: null,
        detail: 'Main is running.',
      },
      {
        id: 'general',
        name: 'General',
        state: 'parked',
        key: '2',
        panel: 'resume',
        action: 'resume',
        detail: 'Parked to save memory.',
      },
    ],
  },
  terminal_resume_result: { type: 'terminal_resume_result', thread_id: 'general', outcome: 'asked' },
  terminal_select: { type: 'terminal_select', session: 'general' },
  run_result: { type: 'run_result', client_msg_id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V3', ok: false, reason: 'expired' },
  folder_picked: { type: 'folder_picked', req: 'r12', path: '/Users/alex/Projects' },
  folder_dropped: {
    type: 'folder_dropped',
    req: 'r12',
    name: 'Family recipes',
    drop: '5F0C2E7A9B1D4C3E8A6F7B2D1E9C0A54',
  },
  capture_drop: {
    type: 'capture_drop',
    req: 'r12',
    thread_id: null,
    mime: 'image/png',
    data_b64: 'iVBORw0KGgo=',
    width: 1280,
    height: 800,
    mode: 'region',
  },
}

/** Messages that must NEVER validate, whichever direction they are tried in. */
const MUST_REJECT: Array<[string, unknown]> = [
  ['open_external javascript:', { type: 'open_external', url: 'javascript:alert(1)' }],
  ['open_external file:', { type: 'open_external', url: 'file:///etc/passwd' }],
  ['notify absolute navigate', { ...SAMPLES.notify, navigate: 'https://evil.example.net' }],
  ['notify backslash navigate', { ...SAMPLES.notify, navigate: '/\\evil.example' }],
  ['notify tab navigate', { ...SAMPLES.notify, navigate: '/\t/evil.example' }],
  ['navigate to media', { type: 'navigate', path: '/media/x' }],
  ['unknown field', { ...SAMPLES.badge, extra: true }],
  ['unknown type', { type: 'eval', js: '1' }],
  // The feed is counts and ids only. The Mac app answers both with `.companionInvalid` (it clears the feed), not nil.
  ['companion_state carries text', { ...SAMPLES.companion_state, text: 'a thread name or a reply' }],
  ['companion_state negative count', { ...SAMPLES.companion_state, needs: -1 }],
  ['terminal_view carries text', { ...SAMPLES.terminal_view, text: 'ls' }],
  ['terminal_view negative size', { type: 'terminal_view', rect: { x: 0, y: 0, width: -1, height: 1 } }],
  ['terminal_view hostile session', { ...SAMPLES.terminal_view, session: '=agent' }],
  ['terminal_view session is a tmux target', { ...SAMPLES.terminal_view, session: 't-general' }],
  ['terminal_resume hostile thread', { type: 'terminal_resume', thread_id: '../x' }],
  ['terminal_resume main', { type: 'terminal_resume', thread_id: 'all' }],
  ['terminal_select hostile session', { type: 'terminal_select', session: '=agent' }],
  ['new_pair_code carries a code', { type: 'new_pair_code', code: '0123456789ABCDEFGHJKMNPQRS' }],
  ['terminal_leave carries a rect', { type: 'terminal_leave', rect: null }],
  ['modal_view composer is only ever true', { type: 'modal_view', rect: null, composer: false }],
  ['modal_view carries a title', { type: 'modal_view', rect: null, title: 'x' }],
  ['pick_folder relative start', { type: 'pick_folder', req: 'r12', start: 'Projects' }],
  ['dropped_folder names a folder', { type: 'dropped_folder', req: 'r12', path: '/etc' }],
  ['pick_folder tells the panel what to allow', { type: 'pick_folder', req: 'r12', canChooseFiles: true }],
  ['shell_pane carries text to type', { ...SAMPLES.shell_pane, input: 'ls\n' }],
  ['shell_pane names a command', { ...SAMPLES.shell_pane, command: '/bin/sh' }],
  ['shell_pane names an environment', { ...SAMPLES.shell_pane, env: { PATH: '/tmp' } }],
  ['shell_pane relative cwd', { ...SAMPLES.shell_pane, cwd: 'Projects' }],
  ['shell_pane without a thread', { type: 'shell_pane', rect: null }],
  ['shell_pane thread is a tmux target', { ...SAMPLES.shell_pane, thread_id: 't-general' }],
  [
    'shell_pane negative size',
    { type: 'shell_pane', thread_id: 'general', rect: { x: 0, y: 0, width: -1, height: 1 } },
  ],
  ['shell_pane_close carries text', { type: 'shell_pane_close', thread_id: 'general', input: 'exit' }],
  ['run_witness carries the script', { ...SAMPLES.run_witness, script: 'ls\n' }],
  ['run_witness carries text to type', { ...SAMPLES.run_witness, input: 'ls\n' }],
  ['run_witness hash in capitals', { ...SAMPLES.run_witness, script_sha256: 'A'.repeat(64) }],
  ['run_witness short hash', { ...SAMPLES.run_witness, script_sha256: 'a'.repeat(63) }],
  ['run_witness without a message id', { type: 'run_witness', thread_id: 'general', script_sha256: 'a'.repeat(64) }],
  ['run_witness names a time', { ...SAMPLES.run_witness, at: 0 }],
  ['run_result carries text', { ...SAMPLES.run_result, text: 'ls' }],
  ['run_result unknown reason', { ...SAMPLES.run_result, reason: 'because' }],
  ['run_result hostile id', { ...SAMPLES.run_result, client_msg_id: '../x' }],
  [
    'capture_drop names the window',
    {
      type: 'capture_drop',
      req: 'r12',
      thread_id: null,
      mime: 'image/png',
      data_b64: 'AAAA',
      width: 1,
      height: 1,
      mode: 'window',
      window_title: 'Mail',
    },
  ],
  [
    'capture_drop not a png',
    {
      type: 'capture_drop',
      req: 'r12',
      thread_id: null,
      mime: 'image/jpeg',
      data_b64: 'AAAA',
      width: 1,
      height: 1,
      mode: 'full',
    },
  ],
  ['capture_ack unknown reason', { type: 'capture_ack', req: 'r12', ok: false, reason: 'busy' }],
  ['folder_picked relative path', { type: 'folder_picked', req: 'r12', path: 'Projects' }],
  ['folder_picked control character', { type: 'folder_picked', req: 'r12', path: '/a\u0000b' }],
  ['notify_permission unknown state', { type: 'notify_permission', state: 'maybe' }],
]

/** The `mac_settings` block of the file: the row list (ids, tabs and who draws them; no words) and the examples. */
function macSettings(): unknown {
  const schemas = { web_to_native: WebToNative, native_to_web: NativeToWeb } as const
  for (const [dir, message] of MAC_VALID)
    if (!schemas[dir].safeParse(message).success) throw new Error(`valid example refused: ${JSON.stringify(message)}`)
  for (const [dir, name, message] of MAC_INVALID)
    if (schemas[dir].safeParse(message).success) throw new Error(`"${name}" must be rejected but it is accepted`)
  for (const [name, row] of MAC_DROPPED_ROWS)
    if (MacSettingsRowValue.safeParse(row).success) throw new Error(`row "${name}" must be dropped but it is read`)
  for (const [name, row] of MAC_DROPPED_NOTES)
    if (MacSettingsRowValue.parse(row).note !== null) throw new Error(`note of "${name}" must be dropped`)
  return {
    notes: Object.entries(MAC_SETTING_NOTES).map(([code, keys]) => ({ code, keys })),
    themes: STOCK_THEME_IDS.map((id) => ({ id })),
    rows: MAC_SETTINGS_ROWS.map((r) => ({
      id: r.id,
      tab: r.tab,
      draw: r.draw,
      title: r.title,
      line: r.explanation,
      ...(r.draw === 'page' ? { press: r.press } : {}),
    })),
    sequences: MAC_SEQUENCES.map(([name, steps]) => ({
      name,
      steps: steps.map(([direction, message]) => ({ direction, message })),
    })),
    gentle_rows: MAC_GENTLE_ROWS.map(([name, row, read_as]) => ({ name, row, read_as })),
    gentle_messages: MAC_GENTLE_MESSAGES.map(([name, message, read_as]) => ({ name, message, read_as })),
    valid: MAC_VALID.map(([direction, message]) => ({ direction, message })),
    invalid: MAC_INVALID.map(([direction, name, message]) => ({ direction, name, message })),
    dropped_rows: MAC_DROPPED_ROWS.map(([name, row]) => ({ name, row })),
    dropped_notes: MAC_DROPPED_NOTES.map(([name, row]) => ({ name, row })),
  }
}

function build(): string {
  const dirs = { web_to_native: WEB_TO_NATIVE, native_to_web: NATIVE_TO_WEB } as const
  const out: Record<string, Record<string, { sample: unknown; json_schema: unknown }>> = {}
  for (const [dir, table] of Object.entries(dirs)) {
    out[dir] = {}
    for (const [type, schema] of Object.entries(table)) {
      const sample = SAMPLES[type]
      if (!sample) throw new Error(`no sample for ${dir}/${type}`)
      const r = schema.safeParse(sample)
      if (!r.success) throw new Error(`sample for ${dir}/${type} fails its own schema: ${r.error.message}`)
      ;(out[dir] as Record<string, unknown>)[type] = {
        sample,
        json_schema: nativeJsonSchema(schema),
      }
    }
  }
  const all = [...Object.values(WEB_TO_NATIVE), ...Object.values(NATIVE_TO_WEB)]
  for (const [name, bad] of MUST_REJECT)
    if (all.some((s) => s.safeParse(bad).success))
      throw new Error(`"${name}" must be rejected but one schema accepts it`)
  return `${JSON.stringify({ shell_api: 1, ...out, mac_settings: macSettings() }, null, 2)}\n`
}

function main(argv: string[]): number {
  const check = argv.includes('--check')
  const i = argv.indexOf('--dir')
  const dir = i >= 0 ? (argv[i + 1] ?? '') : DEFAULT_DIR
  if (!dir) {
    console.error('usage: node scripts/native-fixtures.ts [--check] [--dir <dir>]')
    return 64
  }
  const file = join(dir, 'messages.json')
  let next: string
  try {
    next = build()
  } catch (e) {
    console.error(`native-fixtures: ${(e as Error).message}`)
    return 1
  }
  if (check) {
    if (!existsSync(file)) {
      console.error(`native fixtures are out of date: ${file} is missing (run: node scripts/native-fixtures.ts)`)
      return 1
    }
    if (readFileSync(file, 'utf8') !== next) {
      console.error(
        `native fixtures are out of date: ${file} differs from packages/protocol/src/native.ts.\n` +
          'If the schema change is intended, run `node scripts/native-fixtures.ts` and commit the diff (the native apps build against it).',
      )
      return 1
    }
    console.log('native fixtures: up to date')
    return 0
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, next)
  console.log(`native fixtures: wrote ${file}`)
  return 0
}

process.exitCode = main(process.argv.slice(2))
