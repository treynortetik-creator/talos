// Pins the lists of agent tool names (tools/table.ts), contents and order. Written before they were derived from one table
// (it lived in packages/protocol/test until the table moved into the bridge) and unchanged since: moving a tool between lists, or reordering one, fails here.
import { describe, expect, test as it } from 'bun:test'
import {
  ATTACHMENT_BRIDGE_TOOLS,
  BRIDGE_TOOLS,
  CONFIG_BRIDGE_TOOLS,
  MOD_BRIDGE_TOOLS,
  SCHEDULE_BRIDGE_TOOLS,
  WORKER_BRIDGE_TOOLS,
  WORKER_THREAD_LOCKED_TOOLS,
} from '../src/tools/table.ts'

describe('agent tool name lists', () => {
  it('hold the 12 bridge tools of spec 4.4, once each (voice_progress is archived)', () => {
    expect(BRIDGE_TOOLS).toHaveLength(12)
    expect(new Set(BRIDGE_TOOLS).size).toBe(12)
  })

  it('hold exactly these names in this order', () => {
    expect([...BRIDGE_TOOLS]).toEqual([
      'reply',
      'attach',
      'card',
      'card_result',
      'no_answer',
      'set_status',
      'list_threads',
      'create_thread',
      'archive_thread',
      'read_thread',
      'inbox_triage',
      'inbox_raw',
    ])
    expect([...SCHEDULE_BRIDGE_TOOLS]).toEqual([
      'schedules_list',
      'schedule_propose',
      'schedule_run_start',
      'schedule_run_done',
      'schedule_rerun',
      'wake_me',
    ])
    expect([...CONFIG_BRIDGE_TOOLS]).toEqual(['config_propose', 'settings_read', 'set_thread_instructions'])
    expect([...ATTACHMENT_BRIDGE_TOOLS]).toEqual(['retry_attachment'])
    expect([...MOD_BRIDGE_TOOLS]).toEqual(['talos_mod_hello', 'talos_mod_sync'])
  })

  it('give a worker these tools, and lock these to its thread', () => {
    expect([...WORKER_BRIDGE_TOOLS]).toEqual([
      'reply',
      'attach',
      'card',
      'card_result',
      'no_answer',
      'set_status',
      'list_threads',
      'create_thread',
      'read_thread',
      'schedules_list',
      'schedule_propose',
      'schedule_run_start',
      'schedule_run_done',
      'wake_me',
      'config_propose',
      'settings_read',
      'set_thread_instructions',
      'publish_page',
      'read_inbound',
      'memory_note_read',
      'handoff',
      'slack_reply',
      'slack_whoami',
      'fleet_send',
      'fleet_status',
      'restart_main',
      'screen_shot',
      'screen_click',
      'screen_type',
      'screen_key',
      'screen_scroll',
      'screen_apps',
      'screen_open_app',
    ])
    expect([...WORKER_THREAD_LOCKED_TOOLS]).toEqual([
      'reply',
      'attach',
      'card',
      'no_answer',
      'set_status',
      'create_thread',
      'read_thread',
      'schedule_propose',
      'config_propose',
      'publish_page',
      'handoff',
      'slack_reply',
    ])
  })
})
