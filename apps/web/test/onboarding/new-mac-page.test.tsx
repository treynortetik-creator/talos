// The page a new Mac opens in its browser: the four words are in Talos on that Mac, not here.
import { b64urlEncode, newMacPage, newMacWords } from '@talos-app/protocol'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { expect, it, vi } from 'vitest'
import { NewMacPage } from '../../src/features/new-mac/NewMacPage.tsx'

it('names the Mac and never the words', async () => {
  const [id, nonce, pubkey] = [16, 16, 32].map((n) => b64urlEncode(new Uint8Array(n).fill(7))) as [
    string,
    string,
    string,
  ]
  const answer = { options: {}, name: 'Studio', nonce }
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(answer), { status: 200 }))
  render(
    <MemoryRouter initialEntries={[newMacPage(id, pubkey)]}>
      <NewMacPage />
    </MemoryRouter>,
  )
  expect(await screen.findByText('Sign in only if you started this yourself, in Talos on “Studio”.')).toBeTruthy()
  expect(screen.queryByRole('list')).toBeNull()
  for (const w of newMacWords({ id, nonce, pubkey })) expect(document.body.textContent).not.toContain(w)
})
