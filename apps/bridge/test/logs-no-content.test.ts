// The bridge's log holds no message text after a session: an owner message, the agent's reply and a card go through the real
// bridge on a fake relay, at debug level, and the lines it logged are searched for the text, the device key and the send
// signatures. (The relay side of the same rule is apps/relay/test/core/misc.test.ts; this replaces the log half of the old
// browser spec "logs hold no message text, tokens, codes or cookies after a full session".)
import { expect, test } from 'bun:test'
import { createLogger } from '../src/log.ts'
import { HARNESS_START_MS, startHarness } from './helpers.ts'

const MARK = 'zq-private-marker-8841'

test(
  'after a message, a reply and a card, the debug log has no message text, signature or key',
  async () => {
    const lines: string[] = []
    const h = await startHarness({ bridge: { logger: createLogger(null, 'debug', (l) => lines.push(l)) } })
    try {
      const delivered = Promise.withResolvers<void>()
      h.bridge.setEmit(async (note) => {
        if (note.content.includes(MARK)) delivered.resolve()
      })
      const sent = await h.app.sendMessage('general', `${MARK} message`)
      await delivered.promise
      const reply = await h.bridge.callTool('reply', { thread_id: 'general', text: `${MARK} reply` })
      expect(reply.isError).toBeFalsy()
      await h.app.expectFrame('reply', (f) => f.message.text === `${MARK} reply`)
      const card = await h.bridge.callTool('card', {
        thread_id: 'general',
        kind: 'generic',
        title: `${MARK} card`,
        summary: `${MARK} summary`,
        primary_label: 'Archive',
        kill_label: 'Kill archive',
        risk: 'low',
        origin: 'chat',
        body: `${MARK} body`,
      })
      expect(card.isError, card.content[0]?.text).toBeFalsy()
      await h.app.expectFrame('card.create')

      const log = lines.join('\n')
      expect(log.length).toBeGreaterThan(100) // the bridge did log: an empty log would pass for the wrong reason
      expect(log).not.toContain(MARK)
      expect(log).not.toContain(sent.osig)
      expect(log).not.toContain(h.relay.bridgeKey.keyId)
      expect(log).not.toContain(h.relay.bridgeKey.privateKeyPkcs8B64)
      expect(log).not.toMatch(/stepup_token|"osig"|code_auth|talos-rotate|BEGIN PRIVATE/)
    } finally {
      await h.stop()
    }
  },
  HARNESS_START_MS + 30_000,
)
