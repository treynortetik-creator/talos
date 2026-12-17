// The tools Talos's own MCP server (`talos-app`) registers, by the name the bridge gives them. A permission card shows plain words only
// for a name on this list (apps/web/src/features/cards/talosToolWords.ts); the bridge test `talos-tool-names.test.ts` keeps it equal to
// the tool table, so a tool added there without a line here fails that test. `talos-app` itself is reserved in McpAddedName
// (a tool the owner adds can never take that prefix).

/** The prefix Claude Code puts on every tool of the `talos-app` server. */
export const TALOS_TOOL_PREFIX = 'mcp__talos-app__'

export const TALOS_TOOL_NAMES: readonly string[] = [
  'app_result',
  'app_show',
  'archive_thread',
  'attach',
  'browser_import_logins',
  'card',
  'card_result',
  'config_propose',
  'create_thread',
  'fleet_send',
  'fleet_status',
  'handoff',
  'inbox_raw',
  'inbox_triage',
  'list_apps',
  'list_threads',
  'memory_note_read',
  'peer_send',
  'permission_mode',
  'publish_page',
  'read_inbound',
  'read_thread',
  'reply',
  'restart_main',
  'retry_attachment',
  'schedule_propose',
  'schedule_rerun',
  'schedule_run_done',
  'schedule_run_start',
  'schedules_list',
  'screen_apps',
  'screen_click',
  'screen_key',
  'screen_open_app',
  'screen_scroll',
  'screen_shot',
  'screen_type',
  'set_status',
  'set_thread_instructions',
  'settings_read',
  'talos_mod_hello',
  'talos_mod_sync',
  'thread_session',
  'wake_me',
]
