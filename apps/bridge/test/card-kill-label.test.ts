// Issue 1621: an agent put the second option of a decision on the kill button ("Choose mosslight"); the owner's tap was recorded as a
// kill and the choice was lost. The `card` tool now refuses a kill_label that does not read as a kill or cancel, and says where a
// real pick between options goes (AskUserQuestion). Cards the bridge makes itself keep their own wording ("Keep current").
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type CardT, CONFIG_PROPOSE_FEATURE, CUSTOM_THEMES_FEATURE, STOCK_THEMES } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { killLabelProblem } from '../src/tools/card-kill-label.ts'
import { eventually, type Harness, startHarness, waitFor } from './helpers.ts'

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
      expect(text(r), label).toContain('Kill draft')
    }
    expect(created(h)).toHaveLength(0)
    expect(h.bridge.ctx.ledger.list('pending')).toHaveLength(0)
  })

  test('an empty or blank kill_label is refused', async () => {
    h = await startHarness()
    for (const label of ['', '   ']) {
      const r = await h.bridge.callTool('card', decision(label))
      expect(r.isError, JSON.stringify(label)).toBe(true)
      expect(text(r)).toContain('kill_label')
    }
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
      'Not now',
      'Deny',
      'decline',
      'Reject',
    ]) {
      const r = await h.bridge.callTool('card', decision(label))
      expect(r.isError, `${label}: ${text(r)}`).toBeFalsy()
    }
    expect(created(h).map((c) => c.kill_label)).toHaveLength(10)
  })

  test('a decision card body is drawn as markdown unless the agent says plain; a message or generic body stays plain', async () => {
    h = await startHarness()
    const { body_format: _omit, ...noFormat } = decision('Kill draft')
    const d = await h.bridge.callTool('card', noFormat)
    expect(d.isError, text(d)).toBeFalsy()
    const m = await h.bridge.callTool('card', {
      ...noFormat,
      kind: 'message',
      destination: [{ label: 'To', value: 'someone@example.com' }],
    })
    expect(m.isError, text(m)).toBeFalsy()
    const p = await h.bridge.callTool('card', { ...noFormat, body_format: 'plain' })
    expect(p.isError, text(p)).toBeFalsy()
    // a generic card approves deletes and pushes: `rm build/*.o` must not lose its globs to italics
    const g = await h.bridge.callTool('card', { ...noFormat, kind: 'generic', body: 'rm build/*.o dist/*.map' })
    expect(g.isError, text(g)).toBeFalsy()
    await eventually(() => expect(created(h as Harness)).toHaveLength(4))
    expect(created(h).map((c) => [c.kind, c.body_format])).toEqual([
      ['decision', 'markdown'],
      ['message', 'plain'],
      ['decision', 'plain'],
      ['generic', 'plain'],
    ])
  })

  test('the check is a plain first-word rule: a kill word later in the label does not pass it', () => {
    expect(killLabelProblem('Kill draft')).toBeNull()
    expect(killLabelProblem('  cancel it ')).toBeNull()
    expect(killLabelProblem("Don't send")).toBeNull()
    expect(killLabelProblem('Not now')).toBeNull()
    expect(killLabelProblem('Choose mosslight, not kill')).not.toBeNull()
    expect(killLabelProblem('Reject PR')).not.toBeNull()
    expect(killLabelProblem('Kill the whole big thing')).not.toBeNull() // more than three words
    expect(killLabelProblem('Cancellation fee')).not.toBeNull() // a word, not a prefix
    expect(killLabelProblem('Nope, bluefern')).not.toBeNull()
  })

  test('a card the bridge makes keeps its own kill wording (Keep current): the check is not in the protocol schema', async () => {
    h = await startHarness({
      relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE, CUSTOM_THEMES_FEATURE] },
      config: (c) => ({ ...c, settings_lock: true }),
    })
    const msg = 'make the app look different'
    await h.app.sendMessage('general', msg)
    await waitFor(
      () =>
        (h as Harness).bridge.ctx.store
          .ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 50)
          .some((m) => m.text === msg),
      4000,
      'owner row',
    )
    const theme = { ...structuredClone(STOCK_THEMES[1]), name: 'dusk' }
    const r = await h.bridge.callTool('config_propose', {
      thread_id: 'general',
      reason: 'you asked for dusk',
      changes: [{ path: 'theme', value: theme }],
    })
    expect(r.isError, text(r)).toBeFalsy()
    await eventually(() => expect(created(h as Harness).some((c) => c.kind === 'config')).toBe(true))
    expect(created(h).find((c) => c.kind === 'config')?.kill_label).toBe('Keep current')
    // and the schema itself takes any label, so every bridge-made card still parses
    const { Card } = await import('@talos-app/protocol')
    expect(Card.safeParse({ ...created(h)[0], kill_label: 'Not now' }).success).toBe(true)
  })
})
