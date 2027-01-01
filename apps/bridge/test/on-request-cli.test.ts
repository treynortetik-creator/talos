// `theme reset`, `memory init` and `lead init` (owner ruling 2026-11-14): the agent runs them when the owner asked and "Lock Talos
// settings" is off; typed in a terminal they are the owner's own. The real config file and the real history.sqlite.
import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId } from '@talos-app/protocol'
import { loadExampleConfig } from '@talos-app/testkit'
import { loadEnv } from '../src/config.ts'
import { HistoryStore } from '../src/history-store.ts'
import { onRequestRefusal, ownerAskedRecently } from '../src/on-request-cli.ts'
import { SETTINGS_LOCKED } from '../src/trust.ts'
import { tempHome } from './helpers.ts'
import { spokenAgo } from './spoken-ago.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

function world(o: { lock?: boolean; said?: { thread: string; minutes: number; via?: string }; spoken?: string } = {}) {
  const home = tempHome('talos-onreq-')
  homes.push(home)
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ ...loadExampleConfig('default'), ...(o.lock ? { settings_lock: true } : {}) }),
    { mode: 0o600 },
  )
  const store = new HistoryStore(join(home, 'history.sqlite'))
  if (o.said)
    store.addMessage({
      id: newId('m'),
      thread_id: o.said.thread,
      author: 'owner',
      kind: 'text',
      text: 'reset the theme, it is unreadable',
      format: 'plain',
      attachments: [],
      via: o.said.via ?? 'app',
      created_at: new Date(Date.now() + o.said.minutes * 60_000).toISOString(),
    } as never)
  if (o.spoken) spokenAgo({ store }, 16, o.spoken) // still no ask after the 15 minutes
  store.close()
  return loadEnv({ TALOS_APP_HOME: home } as Record<string, string>)
}

describe('the agent runs them only when the owner asked', () => {
  test('more than two hours ago, or only a share: refused', () => {
    expect(onRequestRefusal(world({ said: { thread: 'general', minutes: -121 } }), ['theme', 'reset'])).toMatch(
      /only when the owner asked/,
    )
    expect(
      onRequestRefusal(world({ said: { thread: 'general', minutes: -1, via: 'share' } }), ['theme', 'reset']),
    ).toMatch(/only when the owner asked/)
    const aloud = world({ said: { thread: 'general', minutes: -1 }, spoken: 'trip' }) // spoken words and approvals
    expect(onRequestRefusal(aloud, ['theme', 'reset'])).toMatch(/spoke aloud/)
    expect(ownerAskedRecently(aloud)).toBe(false)
  })

  test('the lock holds in a terminal too (a terminal can be faked); unlocked, a terminal needs no ask', () => {
    expect(onRequestRefusal(world({ lock: true }), ['theme', 'reset'], Date.now(), { terminal: true })).toBe(
      SETTINGS_LOCKED,
    )
    expect(onRequestRefusal(world(), ['theme', 'reset'], Date.now(), { terminal: true })).toBeUndefined()
  })

  test('memory init --defaults at install time (no history.sqlite, no memory.json) runs without an ask; the lock still holds', () => {
    const bare = tempHome('talos-onreq-')
    homes.push(bare)
    const env = loadEnv({ TALOS_APP_HOME: bare } as Record<string, string>)
    // no config, no history, no memory.json: an installer before anything else (the Mac app's Create, Windows Setup)
    expect(onRequestRefusal(env, ['memory', 'init', '--defaults'])).toBeUndefined()
    // a config exists (the bridge was set up first) and nothing else: still install time
    writeFileSync(join(bare, 'config.json'), JSON.stringify(loadExampleConfig('default')), { mode: 0o600 })
    expect(onRequestRefusal(env, ['memory', 'init', '--defaults'])).toBeUndefined()
    // the plain interactive form gets no such pass
    expect(onRequestRefusal(env, ['memory', 'init'])).toMatch(/only when the owner asked|history/)
    // the lock on: refused, even at install time
    writeFileSync(join(bare, 'config.json'), JSON.stringify({ ...loadExampleConfig('default'), settings_lock: true }), {
      mode: 0o600,
    })
    expect(onRequestRefusal(env, ['memory', 'init', '--defaults'])).toBe(SETTINGS_LOCKED)
  })

  test('memory init --defaults at install time names no other folder, and a broken config is refused, not skipped', () => {
    const home = tempHome('talos-onreq-')
    homes.push(home)
    const env = loadEnv({ TALOS_APP_HOME: home } as Record<string, string>)
    // only the folder it runs in: any --agent-dir (a folder of the caller's choosing) gets the normal rule
    expect(onRequestRefusal(env, ['memory', 'init', '--defaults', '--agent-dir', '/home/alex/Documents'])).toBeDefined()
    expect(onRequestRefusal(env, ['memory', 'init', '--agent-dir', '--defaults'])).toBeDefined()
    // a config that is there but does not parse may hold the lock: refused, as the normal path does
    writeFileSync(join(home, 'config.json'), '{ not json', { mode: 0o600 })
    expect(onRequestRefusal(env, ['memory', 'init', '--defaults'])).toMatch(/config\.json/)
  })
})
