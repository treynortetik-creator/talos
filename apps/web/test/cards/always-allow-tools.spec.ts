// Always allow on a Claude Code tool rule, the whole path on a phone in fake mode (the made-up bridge keeps a rule with the real bridge's
// checks): a permission card that carries Claude Code's offer -> "Always allow: run `git status` in the main agent" (one tap, signed) ->
// a broad rule (`python:*`) shows its plain warning on the button -> Settings > Always allowed lists both, with the line that they apply
// from the session's next start, the broad one flagged -> Remove. The bridge never answers a call on a stored rule (Claude Code does, from
// its settings file), so the same call raises its card again. Screenshots of each step land in test-results/shots/always-allow-tools/.
import { mkdirSync } from 'node:fs'
import { expect, type Locator, type Page, test } from '@playwright/test'
import { type CardT, composePermissionCard } from '@talos-app/protocol'

test.use({ bypassCSP: true })

const NOW = '2026-10-28T16:00:00.000Z'
const RULES = [{ tool: 'Bash', content: 'git status' }]
const BROAD = [{ tool: 'Bash', content: 'python:*' }]
const callCard = (id: string, requestId: string, command: string, rules: typeof RULES): CardT => {
  const c = composePermissionCard({
    request: {
      request_id: requestId,
      tool_name: 'Bash',
      description: 'Run it',
      input_preview: JSON.stringify({ command }),
    },
    card_id: id,
    thread_id: 'general',
    now: Date.parse('2026-10-28T15:59:30.000Z'),
    client_version: '2.1.312',
    deny_note: true,
    session_allow: { rules },
  })
  // what the bridge adds beside the card when it can keep the rules: the scope it proved
  return { ...c, session_allow: { rules, always_scope: 'main' } } as CardT
}
const FIRST = callCard('c_01JBF3V7Q8K2M4N6P8R0S98001', 'bcdfg', 'git status', RULES)
const BROAD_CARD = callCard('c_01JBF3V7Q8K2M4N6P8R0S98002', 'hjkmn', 'python3 -c "print(1)"', BROAD)
const AGAIN = callCard('c_01JBF3V7Q8K2M4N6P8R0S98003', 'npqrs', 'git status', RULES)

type Talos = {
  store: {
    getState: () => { presence: Record<string, unknown> & { features?: string[] } }
    setState: (s: unknown) => void
  }
  sent: Array<Record<string, unknown>>
  raisePermissionCard: (c: unknown) => void
}
const go = (page: Page, path: string) =>
  page.evaluate((p) => {
    window.history.pushState({}, '', p)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, path)
// Open /card/:id after the card was raised. A card raised by the agent is already a row of its thread on screen, and /card/:id
// REMOUNTS that thread's view for the new id (App.tsx: CardRoute keys the screen by id). A locator that matches during that gap
// finds the old row, and a screenshot taken of it then fails with "Element is not attached to the DOM" (a loaded machine stretches
// the gap to some hundred ms). So the old rows are named before the move and waited on until they are gone: the tree that
// replaces them is the one that stays.
const openCard = async (page: Page, id: string) => {
  const old = await page.getByTestId('timeline-card').elementHandles()
  await go(page, `/card/${id}`)
  for (const row of old) await page.waitForFunction((el) => !el.isConnected, row)
}
const raise = (page: Page, card: CardT) =>
  page.evaluate((c) => (window as unknown as { __talos: Talos }).__talos.raisePermissionCard(c), card)
const frames = (page: Page) => page.evaluate(() => (window as unknown as { __talos: Talos }).__talos.sent)
const shot = async (target: Locator | Page, name: string, project: string) => {
  mkdirSync('test-results/shots/always-allow-tools', { recursive: true })
  await target.screenshot({ path: `test-results/shots/always-allow-tools/${name}-${project}.png` })
}

test('Always allow on a tool rule: one tap, a broad rule warns, Settings says when it applies, Remove', async ({
  page,
}, info) => {
  const project = info.project.name
  await page.clock.install({ time: new Date(NOW) })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/threads')
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  await page.evaluate(() => {
    const t = (window as unknown as { __talos: Talos }).__talos
    const s = t.store.getState()
    t.store.setState({
      ...s,
      presence: {
        ...s.presence,
        features: [...(s.presence.features ?? []), 'always-allow/1', 'always-allow/2', 'always-allow-tools/1'],
      },
    })
  })

  // 1. the card: Always allow in plain words, with a look the session button does not have, and no warning on a narrow rule
  await raise(page, FIRST)
  await openCard(page, FIRST.id)
  const face = page.locator(`[data-card-id="${FIRST.id}"]`)
  await expect(face).toBeVisible()
  const always = face.getByRole('button', { name: 'Always allow: run `git status` in the main agent' })
  await expect(always).toBeVisible()
  await expect(face.getByTestId('always-warning')).toHaveCount(0)
  await shot(face, '1-card', project)

  // 2. one tap: the signed allow carries session, always and the hash of the rules and the scope
  await always.click()
  await expect.poll(async () => (await frames(page)).some((f) => f.type === 'card.resolve')).toBe(true)
  expect((await frames(page)).at(-1)).toMatchObject({
    type: 'card.resolve',
    action: 'primary',
    card_id: FIRST.id,
    session: true,
    always: true,
  })
  expect((await frames(page)).at(-1)).toHaveProperty('always_hash')
  await shot(page, '2-tapped', project)

  // 3. a broad rule: the warning is on the button itself, in words
  await raise(page, BROAD_CARD)
  await openCard(page, BROAD_CARD.id)
  const broadFace = page.locator(`[data-card-id="${BROAD_CARD.id}"]`)
  await expect(broadFace).toBeVisible()
  const broad = broadFace.locator('[data-card-always-broad]')
  await expect(broad).toContainText('Always allow: run any command starting with `python` in the main agent')
  await expect(broad.getByTestId('always-warning')).toHaveText('Always allow lets the agent run ANY Python command')
  await shot(broadFace, '3-broad-card', project)
  await broad.click()
  await expect.poll(async () => (await frames(page)).filter((f) => f.type === 'card.resolve').length).toBe(2)

  // 4. Settings lists both in the same words with their scope and when they apply; the broad one is flagged
  await go(page, '/settings/account')
  const list = page.getByTestId('always-allowed')
  await expect(list).toBeVisible()
  await expect(list).toContainText('Run `git status`')
  await expect(list).toContainText('Run any command starting with `python`')
  await expect(list).toContainText('In the main agent')
  await expect(list).toContainText('apply from the next start of the session they belong to')
  await expect(list.locator('[data-tool-rule-broad]')).toHaveCount(1)
  await expect(list.locator('[data-tool-rule-broad]')).toContainText('ANY Python command')
  await list.scrollIntoViewIfNeeded()
  await shot(list, '4-settings', project)
  await list.getByRole('button', { name: /^Remove: Run any command starting with `python`/ }).click()
  await expect.poll(async () => (await frames(page)).some((f) => f.type === 'config.patch')).toBe(true)
  const patch = (await frames(page)).find((f) => f.type === 'config.patch') as {
    patch: { always_allow_tools: unknown[] }
  }
  expect(patch.patch.always_allow_tools).toHaveLength(1)
  await expect(list).not.toContainText('ANY Python command')
  await expect(list).toContainText('Run `git status`')
  await shot(list, '5-removed', project)

  // 5. the bridge never answers a call itself: the same call raises its card, and the card offers Always allow again
  await raise(page, AGAIN)
  await openCard(page, AGAIN.id)
  const again = page.locator(`[data-card-id="${AGAIN.id}"]`)
  await expect(again).toBeVisible()
  await expect(again.getByRole('button', { name: 'Always allow: run `git status` in the main agent' })).toBeVisible()
  await shot(again, '6-asks-again', project)
})
