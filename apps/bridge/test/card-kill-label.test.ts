// Issue 1621: an agent put the second option of a decision on the kill button ("Choose mosslight"); the owner's tap was recorded as a
// kill and the choice was lost. The `card` tool now refuses a kill_label that does not read as a kill or cancel, and says where a
// real pick between options goes (AskUserQuestion). Cards the bridge makes itself keep their own wording ("Keep current").
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(60_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const created = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create')
    .map((r) => r.raw.card as CardT)

const decision = (kill_label: string) => ({
  thread_id: 'general',
  kind: 'decision',
  title: 'Garden app project name: bluefern or mosslight?',
  primary_label: 'Choose bluefern',
  kill_label,
  risk: 'low',
  origin: 'chat',
  body: '- **bluefern**\n- **mosslight**',
  body_format: 'markdown',
})

describe('the card tool and its kill button', () => {
  test('a kill_label that reads as an option is refused, and no card is made', async () => {
    h = await startHarness()
    for (const label of [
      'Choose mosslight',
      'mosslight',
      'Option B',
      'Use mosslight',
      'Pick the second',
      // verbs that are often a choice themselves (R1-5): "Approve PR / Reject PR" must not put Reject on the kill button
      'Reject PR',
      'Decline bluefern',
      'Delete bluefern',
      'Deny mosslight',
      'Drop bluefern',
      'Discard mosslight',
      'Skip bluefern',
      // a kill word followed by an option, or a long label
      'No, use mosslight',
      'Not now, mosslight',
      'Kill, bluefern',
      'Cancel and use mosslight please',
    ]) {
      const r = await h.bridge.callTool('card', decision(label))
      expect(r.isError, label).toBe(true)
      expect(text(r), label).toContain('kill_label')
      // the error tells the agent what to do instead
      // reply choices first (they work in every mode), AskUserQuestion only second
      expect(text(r), label).toMatch(/choices[\s\S]*AskUserQuestion/)
      expect(text(r), label).toContain('No, keep it')
    }
    expect(created(h)).toHaveLength(0)
    expect(h.bridge.ctx.ledger.list('pending')).toHaveLength(0)
  })

  test('a real kill or cancel label is accepted', async () => {
    h = await startHarness()
    // a bare Deny / Decline / Reject is the natural decline on an approval card and names nothing (only with an object is it refused)
    for (const label of [
      'Kill draft',
      'Cancel send',
      'Dismiss',
      'Stop the deploy',
      'Abort send',
      'No',
      'No, keep it',
      'Not now',
      'Deny',
      'decline',
      'Reject',
    ]) {
      const r = await h.bridge.callTool('card', decision(label))
      expect(r.isError, `${label}: ${text(r)}`).toBeFalsy()
    }
    expect(created(h).map((c) => c.kill_label)).toEqual(expect.arrayContaining(['Cancel draft', 'No, keep it']))
  })
})
