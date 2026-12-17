import { newId, SearchHit } from '@talos-app/protocol'
import { act, fireEvent, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ThreadSearchPanel } from '../../src/features/search/ThreadSearchPanel.tsx'
import { TalosClientError } from '../../src/lib/client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { resultsOf } from './captured.ts'

it('retains earlier hits when the next page fails and retries the same cursor', async () => {
  const c = setup()
  const hits = Array.from({ length: 55 }, (_, i) => ({
    ...resultsOf('01-relevance', 0).hits[0],
    message_id: String(i),
  }))
  const search = vi
    .fn()
    .mockResolvedValueOnce({ hits: hits.slice(0, 50), nextCursor: 'page2', totalEstimate: 55 })
    .mockRejectedValueOnce(new Error('disconnected'))
    .mockResolvedValueOnce({ hits: hits.slice(50), nextCursor: null, totalEstimate: 55 })
  Object.assign(c, { search: { search } })
  renderWith(<ThreadSearchPanel threadId="general" threadName="General" onClose={() => {}} />, c)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'release' } })
  expect(await screen.findAllByTestId('hit-row')).toHaveLength(50)
  const more = screen.queryByRole('button', { name: /show more/i })
  expect(more).toBeTruthy()
  fireEvent.click(more!)
  await screen.findByRole('alert')
  expect(screen.getAllByTestId('hit-row')).toHaveLength(50)
  fireEvent.click(screen.getByRole('button', { name: /show more|retry/i }))
  await vi.waitFor(() => expect(screen.getAllByTestId('hit-row')).toHaveLength(55))
  expect(search.mock.calls.map(([args]) => args.cursor)).toEqual([null, 'page2', 'page2'])
})

it('offers to refresh an incomplete result set when matches shift between pages', async () => {
  const c = setup()
  const sample = resultsOf('01-relevance', 0).hits[0]
  const hits = Array.from({ length: 56 }, () => SearchHit.parse({ ...sample, message_id: newId('m') }))
  const search = vi
    .fn()
    .mockResolvedValueOnce({ hits: hits.slice(1, 51), nextCursor: 'page2', totalEstimate: 55 })
    .mockResolvedValueOnce({ hits: hits.slice(50), nextCursor: null, totalEstimate: 56 })
    .mockRejectedValueOnce(new Error('disconnected'))
    .mockResolvedValueOnce({ hits: hits.slice(0, 50), nextCursor: 'freshPage2', totalEstimate: 56 })
    .mockResolvedValueOnce({ hits: hits.slice(50), nextCursor: null, totalEstimate: 56 })
  Object.assign(c, { search: { search } })
  renderWith(<ThreadSearchPanel threadId="general" threadName="General" onClose={() => {}} />, c)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'release' } })
  expect(await screen.findAllByTestId('hit-row')).toHaveLength(50)
  fireEvent.click(screen.getByRole('button', { name: 'Show more results' }))
  expect((await screen.findByRole('alert')).textContent).toMatch(/results changed/i)
  expect(screen.getAllByTestId('hit-row')).toHaveLength(55)

  fireEvent.click(screen.getByRole('button', { name: 'Refresh results' }))
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not refresh/i)
  expect(screen.getAllByTestId('hit-row')).toHaveLength(55)
  fireEvent.click(screen.getByRole('button', { name: 'Refresh results' }))
  const more = await screen.findByRole('button', { name: 'Show more results' })
  expect(screen.getAllByTestId('hit-row')).toHaveLength(50)
  fireEvent.click(more)
  await vi.waitFor(() => expect(screen.getAllByTestId('hit-row')).toHaveLength(56))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(search.mock.calls.map(([args]) => args.cursor)).toEqual([null, 'page2', null, null, 'freshPage2'])
})

it('keeps loaded search matches through a disconnect and resumes the same page after reconnect', async () => {
  const c = setup()
  const sample = resultsOf('01-relevance', 0).hits[0]
  const hits = Array.from({ length: 51 }, () => SearchHit.parse({ ...sample, message_id: newId('m') }))
  const waitForMac = Promise.withResolvers<never>()
  const search = vi
    .fn()
    .mockResolvedValueOnce({ hits: hits.slice(0, 50), nextCursor: 'page2', totalEstimate: 51 })
    .mockReturnValueOnce(waitForMac.promise)
    .mockResolvedValueOnce({ hits: hits.slice(50), nextCursor: null, totalEstimate: 51 })
  Object.assign(c, { search: { search } })
  renderWith(<ThreadSearchPanel threadId="general" threadName="General" onClose={() => {}} />, c)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'release' } })
  expect(await screen.findAllByTestId('hit-row')).toHaveLength(50)
  fireEvent.click(screen.getByRole('button', { name: 'Show more results' }))
  await act(async () => c.store.setState((s) => ({ presence: { ...s.presence, bridge_online: false } })))
  expect(screen.queryAllByTestId('hit-row')).toHaveLength(50)

  await act(async () => waitForMac.reject(new Error('disconnected')))
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not load/i)
  await act(async () => c.store.setState((s) => ({ presence: { ...s.presence, bridge_online: true } })))
  fireEvent.click(screen.getByRole('button', { name: 'Show more results' }))
  await vi.waitFor(() => expect(screen.getAllByTestId('hit-row')).toHaveLength(51))
  expect(search.mock.calls.map(([args]) => args.cursor)).toEqual([null, 'page2', 'page2'])
})

it('offers a fresh search, not a retry of the dead cursor, when the Mac says the results changed', async () => {
  const c = setup()
  const sample = resultsOf('01-relevance', 0).hits[0]
  const hits = Array.from({ length: 50 }, () => SearchHit.parse({ ...sample, message_id: newId('m') }))
  const search = vi
    .fn()
    .mockResolvedValueOnce({ hits, nextCursor: 'page2', totalEstimate: 60 })
    .mockRejectedValueOnce(new TalosClientError('bad_query', 'Those results changed. Search again.'))
    .mockResolvedValueOnce({ hits, nextCursor: null, totalEstimate: 50 })
  Object.assign(c, { search: { search } })
  renderWith(<ThreadSearchPanel threadId="general" threadName="General" onClose={() => {}} />, c)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'release' } })
  expect(await screen.findAllByTestId('hit-row')).toHaveLength(50)
  fireEvent.click(screen.getByRole('button', { name: 'Show more results' }))
  expect((await screen.findByRole('alert')).textContent).toMatch(/results changed/i)
  fireEvent.click(screen.getByRole('button', { name: 'Refresh results' }))
  await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(3))
  expect(search.mock.calls.map(([args]) => args.cursor)).toEqual([null, 'page2', null])
})

it('250 matches paged to the 200-hit relevance cap end without a false "results changed" or a loop back (#1834)', async () => {
  const c = setup()
  const sample = resultsOf('01-relevance', 0).hits[0]
  const hits = Array.from({ length: 200 }, () => SearchHit.parse({ ...sample, message_id: newId('m') }))
  const search = vi
    .fn()
    .mockResolvedValueOnce({ hits: hits.slice(0, 50), nextCursor: 'p2', totalEstimate: 250 })
    .mockResolvedValueOnce({ hits: hits.slice(50, 100), nextCursor: 'p3', totalEstimate: 250 })
    .mockResolvedValueOnce({ hits: hits.slice(100, 150), nextCursor: 'p4', totalEstimate: 250 })
    .mockResolvedValueOnce({ hits: hits.slice(150, 200), nextCursor: null, totalEstimate: 250 })
  Object.assign(c, { search: { search } })
  renderWith(<ThreadSearchPanel threadId="general" threadName="General" onClose={() => {}} />, c)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'invoice' } })
  expect(await screen.findAllByTestId('hit-row')).toHaveLength(50)
  for (const n of [100, 150, 200]) {
    fireEvent.click(screen.getByRole('button', { name: 'Show more results' }))
    await vi.waitFor(() => expect(screen.getAllByTestId('hit-row')).toHaveLength(n))
  }
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Refresh results' })).toBeNull()
  expect(search.mock.calls.map(([args]) => args.cursor)).toEqual([null, 'p2', 'p3', 'p4'])
})
