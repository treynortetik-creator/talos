import { type CardT, SetupSpec, type SetupSpecT } from '@talos-app/protocol'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { IntegrationWizard } from '../../src/features/integrations/Wizard.tsx'
import { armed } from '../helpers/arm.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

// After an answer the card says what the owner pressed: while the Mac takes it (Stopping, Sending, Asking for changes), in the
// one-line result, and on Home. A failure is red, gives its reason at once, and offers Try again when asking again is safe.
describe('answer words', () => {
  beforeEach(() => useSession.setState({ status: 'authed' }))

  const at = '2026-10-28T08:41:00.000Z'
  const res = (action: string) => ({ action, at, edited: false, payload_hash: 'sha256:x' })

  describe('a failed card', () => {
    const failed = (over: Record<string, unknown> = {}) =>
      makeCard({
        title: 'Write to the venue',
        state: 'failed',
        resolution: res('primary'),
        result: { ok: false, text: 'The mail server refused it.', at },
        ...over,
      })
    const show = (card: CardT) => {
      const client = setup({ cards: [card] })
      renderWith(<LiveCard id={card.id} />, client)
      return client
    }

    it('Try again sends one message that names neither the card\u2019s id nor its title or reason, and asks for a new card', async () => {
      const card = failed()
      const client = show(card)
      const button = screen.getByRole('button', { name: 'Try again' })
      await userEvent.dblClick(button)
      expect(await screen.findByText('Asked Talos to try again.')).toBeTruthy()
      const sent = client.sent.filter((f) => f.type === 'message')
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ thread_id: card.thread_id })
      expect(sent[0]?.text).toMatch(/failed.*check whether any of it ran.*ask me again/i)
      expect(client.sent.filter((f) => String(f.type).startsWith('card'))).toEqual([])
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    })
  })
})

// A bridge card a newer card replaced reads as replaced, not Expired, and a bridge card never offers "Ask again" (issue #1775).
describe('replaced offer card', () => {
  const OLD = '2020-01-01T00:00:00.000Z'

  describe('a replaced bridge card (#1775)', () => {
    it('a bridge card past its expiry offers no Ask again, an expired agent card still does', () => {
      const bridge = makeCard({ kind: 'schedule', state: 'pending', expires_at: OLD })
      const { unmount } = renderWith(<LiveCard id={bridge.id} />, setup({ cards: [bridge] }))
      expect(screen.queryByTestId('ask-again')).toBeNull()
      unmount()
      const agent = makeCard({ kind: 'email', state: 'expired' })
      renderWith(<LiveCard id={agent.id} />, setup({ cards: [agent] }))
      expect(screen.queryByTestId('ask-again')).not.toBeNull()
    })
  })
})

// Regression tests for the needs-you cards. Each `it` names the finding id it pins.
// R-PASS tests are checks of behaviour that already held.
describe('review pr4', () => {
  const HOSTILE = '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script><svg onload="window.__xss=1">'

  function noInjectedMarkup(root: HTMLElement) {
    expect(root.querySelector('script, svg[onload], img[onerror], iframe, object, embed')).toBeNull()
    for (const a of Array.from(root.querySelectorAll('a[href]'))) {
      expect(a.getAttribute('href') ?? '').toMatch(/^https?:/)
    }
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined()
  }

  const filterSpec = (): SetupSpecT =>
    SetupSpec.parse({
      id: 'generic',
      name: 'Any app',
      category: 'personal',
      icon: 'webhook',
      blurb: 'Anything that can send a webhook.',
      default_thread: 'inbox',
      filters: [{ key: 'important', label: 'Only important', default: true }],
      connect: [
        { type: 'text', md: `${HOSTILE} **1.** step` },
        { type: 'link', label: 'Docs', href_template: 'javascript:alert(1)' },
        { type: 'copy', label: 'URL', value_template: '{{HOOK_URL}}', secret: false },
      ],
      test_hint: HOSTILE,
    })

  describe('PR4 review: integrations', () => {
    it('R-PASS: hostile catalog text and a javascript: link render inert in the wizard', async () => {
      const client = setup()
      client.api.catalog = async () => [filterSpec()]
      const { container } = renderWith(<IntegrationWizard integrationId="generic" onDone={() => {}} />, client)
      await userEvent.click(armed(await screen.findByRole('button', { name: 'Next' })))
      await screen.findByText('URL')
      noInjectedMarkup(container)
    })
  })
})
