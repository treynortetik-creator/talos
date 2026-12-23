// The Linear step's id box says "Leave empty to use the account the API key belongs to". After Back the typed id is still
// there to be seen; a box emptied by hand must reach the relay as blank, or the id typed earlier silently stays (#2277).
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { IntegrationWizard } from '../../src/features/integrations/index.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

const KEY = `lin_api_${'a'.repeat(24)}`
const button = (name: string) => screen.findByRole('button', { name })

async function openStep3() {
  const client = setup()
  const creds = vi.spyOn(client.api.connections, 'credentials')
  renderWith(<IntegrationWizard integrationId="linear" onDone={() => {}} />, client)
  await userEvent.click(await button('Next'))
  const save = async (id: string | null) => {
    await userEvent.type(await screen.findByLabelText('API key'), KEY)
    if (id) await userEvent.type(screen.getByLabelText('Your Linear user id'), id)
    const before = creds.mock.calls.length
    await userEvent.click(await button('Save and continue'))
    await waitFor(() => expect(creds).toHaveBeenCalledTimes(before + 1))
    await screen.findByText('Saved.')
    return creds.mock.calls[before]?.[1]
  }
  return { save }
}

it.each([
  ['Back', ['Back']],
  ['Back twice and Next', ['Back', 'Back', 'Next']],
])('a wrong id is still shown and is taken back by emptying the box after %s', async (_name, clicks) => {
  const { save } = await openStep3()
  expect(await save('sam@example.com')).toEqual({ api_key: KEY, user_id: 'sam@example.com' })
  await userEvent.click(await button('Next'))
  await screen.findByText('Step 4 of 5')
  for (const name of clicks) await userEvent.click(await button(name))
  const box = (await screen.findByLabelText('Your Linear user id')) as HTMLInputElement
  expect(box.value).toBe('sam@example.com')
  await userEvent.clear(box)
  expect(await save(null)).toEqual({ api_key: KEY, user_id: '' })
})
