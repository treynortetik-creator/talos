// @vitest-environment jsdom
// A link to one of Talos's own pages inside an answer opens that page in the window it was clicked in. The real message row and the
// real router, so the click is followed to the page. Anything that is not a plain page of Talos stays plain text.
import { type MessageT, newId } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { BrowserRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Markdown } from '../../src/features/threads/Markdown.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setPlatform, webPlatform } from '../../src/lib/platform.ts'
import { setup } from '../cards/helpers.tsx'

const CARD = 'c_01JZ0000000000000000000000'
const START = '/t/general?m=1'
const openExternal = vi.fn(() => true)

function Where() {
  const l = useLocation()
  return <output data-testid="where">{l.pathname + l.search + l.hash}</output>
}
const where = () => screen.getByTestId('where').textContent

const reply = (text: string, author: MessageT['author'] = 'agent'): MessageT => ({
  id: newId('m'),
  thread_id: 'general',
  author,
  kind: 'text',
  text,
  format: 'markdown',
  attachments: [],
  via: 'app',
  created_at: '2026-01-01T00:00:00.000Z',
})

function answer(text: string, author: MessageT['author'] = 'agent') {
  const client = setup()
  render(
    <ClientProvider client={client}>
      <BrowserRouter>
        <Where />
        <MessageView message={reply(text, author)} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
      </BrowserRouter>
    </ClientProvider>,
  )
  return screen.getByText('the link')
}

beforeEach(() => {
  history.replaceState(null, '', START)
  setPlatform({ ...webPlatform, openExternal })
})
afterEach(() => {
  cleanup()
  setPlatform(webPlatform)
  openExternal.mockClear()
})

it.each([
  ['/home', '/home'],
  ['/needs-you/', '/needs-you'],
  ['/', '/'],
  ['/threads', '/threads'],
  ['/threads/', '/threads'],
  ['/t/taxes', '/t/taxes'],
  ['/t/taxes/overview', '/t/taxes/overview'],
  [`/card/${CARD}`, `/card/${CARD}`],
  ['/schedules', '/schedules'],
  ['/schedules/new', '/schedules/new'],
  ['/schedules/heartbeat/new', '/schedules/heartbeat/new'],
  ['/schedules/morning-brief', '/schedules/morning-brief'],
  ['/settings', '/settings'],
  ['/settings/health', '/settings/health'],
  ['/search', '/search'],
  ['/memory', '/memory'],
  ['/files', '/files'],
  ['/help', '/help'],
])('a link to %s in an answer opens that page here', (href, page) => {
  const link = answer(`see [the link](${href})`)
  fireEvent.click(link)
  expect(where()).toBe(page)
  expect(openExternal).not.toHaveBeenCalled()
})

it.each([
  // screens that start, send, sign in or take over something as they open, or that a link could fill in
  '/terminal',
  '/browser',
  '/drive',
  '/share',
  '/share?text=hello',
  '/open/abc',
  '/enroll',
  '/enroll#code',
  '/join',
  '/login',
  '/welcome',
  '/pdf/md_01JZ0000000000000000000000',
  // not a page of the app
  '/nope',
  '/homes',
  '/api/me',
  '/media/x',
  '/t/',
  '/t/all',
  '/t/Not-A-Thread',
  '/card/nope',
  '/settings/a/b',
  // a page with something added to it, or an address that only looks like one
  '/schedules/morning-brief?edit=1',
  '/search?q=secret',
  '/settings#devices',
  '//evil.example/home',
  '///home',
  '/\\evil.example',
  '/./terminal',
  '/settings/../terminal',
  '/settings/%2e%2e/terminal',
  '/t/%74erminal',
  'home',
  '#home',
])('%s in an answer still does nothing', (href) => {
  const link = answer(`see [the link](<${href}>)`)
  const before = history.length
  fireEvent.click(link)
  fireEvent.keyDown(link, { key: 'Enter' })
  expect(where()).toBe(START)
  expect(history.length).toBe(before)
})

it('only an answer of the agent gets app links', () => {
  fireEvent.click(answer('see [the link](/settings)', 'owner'))
  expect(where()).toBe(START)
})

it('a full web link still leaves the app', () => {
  fireEvent.click(answer('see [the link](https://example.com/home)'))
  expect(openExternal).toHaveBeenCalledWith('https://example.com/home')
  expect(where()).toBe(START)
})

it("a file's own text does not get app links: /settings there means its own site", () => {
  render(
    <BrowserRouter>
      <Where />
      <Markdown text="see [the link](/settings)" />
    </BrowserRouter>,
  )
  const link = screen.getByText('the link')
  expect(link.getAttribute('role')).toBeNull()
  fireEvent.click(link)
  expect(where()).toBe(START)
})
