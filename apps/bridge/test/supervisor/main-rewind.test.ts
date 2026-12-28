import { expect, it } from 'bun:test'
import { join } from 'node:path'
import { createDeviceKey, Message, newId, newUlid, signOwnerFrame } from '@talos-app/protocol'
import { loadExampleConfig } from '@talos-app/testkit'
import { DeviceStore } from '../../src/devices.ts'
import { writeJsonAtomic } from '../../src/fsutil.ts'
import { openHistory } from '../../src/history-store.ts'
import { nullLogger } from '../../src/log.ts'
import { claimMainInbound, queueMainInbound } from '../../src/main-inbound.ts'
import { mainControlResult } from '../../src/session/sdk-main-control.ts'
import { changed, rewindFile, rewindMark } from '../../src/session/sdk-main-rewind.ts'
import { StepJobStore } from '../../src/step-jobs/store.ts'
import { takeMainRewind } from '../../src/supervisor/main-rewind.ts'
import { HandoffLedger } from '../../src/worker/handoff.ts'
import { compactedChat, SID } from '../sdk-thread/rig.ts'
import { world } from './config-dir-world.ts'

it('rewinds the main chat unless a message arrives while it closes', async () => {
  const { home, deps, cfg, save } = world()
  const session = SID(1)
  deps.saveSessionId = (id) => {
    cfg.session = { id }
    save()
  }
  deps.saveSessionId(session)
  const store = openHistory(join(home, 'history.sqlite'))
  const { db } = store
  try {
    new HandoffLedger(db)
    new StepJobStore(db, nullLogger)
    claimMainInbound(db)
    const at = deps.wallMs()
    const ts = new Date(at).toISOString()
    const { deviceId, publicJwk, privateKey } = await createDeviceKey()
    new DeviceStore(join(home, 'devices.json')).pin({ id: deviceId, name: 'Phone', pubkey_jwk: publicJwk }, ts)
    writeJsonAtomic(join(home, 'config.json'), loadExampleConfig())
    const thread_id = 'general'
    const message_id = newId('m')
    const msg = Message.parse({ id: message_id, thread_id, seq: 1, created_at: ts, author: 'owner', kind: 'text' })
    store.addMessage(msg)
    store.addMessage({ ...msg, seq: 2, id: newId('m') })
    const configDir = join(home, '.claude')
    const chat = compactedChat(session).replaceAll('trip', thread_id).replaceAll('before', message_id)
    await Bun.write(join(configDir, 'projects', 'p', `${session}.jsonl`), chat)
    const main_rewind = { epoch: SID(2), thread_id, after: 1, through: 2, shared: [] }
    const envelope = { v: 1, type: 'thread.session.control', device_id: deviceId, ts }
    const tap = { ...envelope, action: 'rewind', thread_id, message_id, main_rewind }
    const seat = { baseHome: home, agentDir: home, configDir, session, env: deps.loginEnv() }
    for (const arrival of [true, false]) {
      const control_id = newUlid()
      const frame = await signOwnerFrame({ ...tap, id: newUlid(), control_id }, privateKey)
      store.kvSet(`ctd:${control_id}`, rewindMark(main_rewind.epoch, at))
      writeJsonAtomic(rewindFile(home), { frame, at })
      await takeMainRewind(home, deps, {
        ...seat,
        current: () => true,
        idle: () => true,
        reminder: () => false,
        close: async () => {
          if (arrival) queueMainInbound(db, home, { content: 'Wait', meta: { trust: 'owner', kind: 'text' } })
          return true
        },
      })
      const result = mainControlResult(store.kvGet(`ctd:${control_id}`))
      if (arrival) {
        expect(result).toMatchObject({ ok: false, text: changed })
        expect(cfg.session).toMatchObject({ id: session })
        const batch = claimMainInbound(db)
        expect(batch.messages.map((m) => m.content)).toEqual(['Wait'])
        claimMainInbound(db, batch.batch_id)
      } else {
        expect(result?.ok).toBe(true)
        expect(cfg.session).not.toMatchObject({ id: session })
      }
    }
  } finally {
    store.close()
  }
})
