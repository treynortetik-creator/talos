// A double tap on Allow in a card's Details: the first tap answers and the card folds, the second lands on what moved under it. In
// the thread that is the message box's Stop, in the same place, and it stopped the agent (seen in the Mac's own web engine).
import { composePermissionCard } from '@talos-app/protocol'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

let t = 1000
beforeEach(() => {
  vi.spyOn(armClock, 'now').mockImplementation(() => t)
  vi.spyOn(armClock, 'lag').mockReturnValue(0)
})
afterEach(() => {
  vi.restoreAllMocks()
})

const press = (el: Element, detail = 1) => {
  if (detail > 0) fireEvent.pointerDown(el)
  fireEvent.click(el, { detail })
}

it.each(['Allow', 'Details'])(
  'the second tap of a double tap on %s with Details open hits nothing that moved under it',
  async (name) => {
    const card = {
      seen: { finds: [] },
      ...composePermissionCard({
        request: {
          request_id: 'abcde',
          tool_name: 'Bash',
          description: 'Push',
          input_preview: '{"command": "git push"}',
        },
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4G0',
        thread_id: 'general',
        now: Date.now(),
        client_version: '2.1.312',
      }),
    }
    const stop = vi.fn()
    renderWith(
      <>
        <LiveCard id={card.id} />
        <button type="button" onClick={stop}>
          Stop
        </button>
      </>,
      setup({ cards: [card] }),
    )
    press(await screen.findByTestId('permission-open'))
    await screen.findByTestId('permission-details')
    t += ARM_MS
    const button = screen.getAllByRole('button').find((b) => b.textContent?.trim() === name)
    press(button as Element)
    await waitFor(() => expect(screen.queryByTestId('permission-details')).toBeNull())
    const under = screen.getByText('Stop')
    t += ARM_MS - 1
    press(under)
    expect(stop).not.toHaveBeenCalled()
    // made in time, but a busy page handles it late: when it was made is what counts
    t += 300
    vi.mocked(armClock.lag).mockReturnValue(300)
    press(under)
    expect(stop).not.toHaveBeenCalled()
    vi.mocked(armClock.lag).mockReturnValue(0)
    t -= 300
    press(under, 0) // the keyboard and a screen reader are no second tap
    expect(stop).toHaveBeenCalledTimes(1)
    t += 1
    press(under)
    expect(stop).toHaveBeenCalledTimes(2)
  },
)
