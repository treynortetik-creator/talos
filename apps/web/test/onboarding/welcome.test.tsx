import type { ReadinessReport } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { markFirstRun, resetFirstRun } from '../../src/features/agent-config/firstRun.ts'
import { SETUP_THREAD_ID } from '../../src/features/agent-config/setupThread.ts'
import { WelcomeRows } from '../../src/features/onboarding/WelcomeRows.tsx'
import { WelcomeScreen } from '../../src/features/onboarding/WelcomeScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)
const ready = {
  claude: { found: true, tooOld: false },
  account: { signedIn: true, planLabel: 'Claude Max Subscription', problem: null },
}
function show(report: ReadinessReport | null) {
  const start = vi.fn()
  render(<WelcomeRows report={report} computer="your Mac" paired={true} onStart={start} />)
  return start
}

it('shows the plan and three setup rows and starts on the owner’s tap', () => {
  const start = show(ready)
  for (const text of ['Claude', 'Ready', 'Claude Max Subscription', 'Phone', 'Paired', 'Folder', 'Automatic'])
    expect(screen.getByText(text)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Start' }))
  expect(start).toHaveBeenCalledOnce()
})

it.each([
  [null, 'Checking…'],
  [{ ...ready, claude: { found: false, tooOld: null } }, 'Install'],
  [{ ...ready, claude: { found: true, tooOld: true } }, 'Update'],
  [{ ...ready, claude: { found: true, tooOld: null } }, 'Needs attention'],
  [{ ...ready, claude: { found: true, tooOld: null }, account: { ...ready.account, signedIn: null } }, 'Checking…'],
  [{ ...ready, account: { signedIn: false, planLabel: null, problem: null } }, 'Sign in'],
  [
    { ...ready, account: { signedIn: true, planLabel: null, problem: 'Remove the provider setting.' } },
    'Remove the provider setting.',
  ],
] as const)('blocks Start when the check reports %j', (report, label) => {
  const start = show(report)
  expect(screen.getByText(label)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Start' }))
  expect(start).not.toHaveBeenCalled()
})

it('a finished probe that could not read Claude’s version says so and what to do, not Checking…', () => {
  show({ ...ready, claude: { found: true, tooOld: null } })
  expect(screen.queryByText('Checking…')).toBeNull()
  expect(screen.getByText(/could not read its version/)).toBeTruthy()
  expect(screen.getByText(/claude --version/)).toBeTruthy()
  expect((screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement).disabled).toBe(true)
})

it('shows install progress without enabling Start, even with a previous ready report', () => {
  show({ ...ready, claude: { ...ready.claude, install: { phase: 'installing', reason: null } } })
  expect(screen.getByText('Installing Claude on your Mac…')).toBeTruthy()
  expect((screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement).disabled).toBe(true)
})

it('keeps Start disabled when a sign-in card supersedes a ready probe', () => {
  render(
    <WelcomeRows
      report={ready}
      signIn={<a href="/card/sign-in">Sign in</a>}
      computer="your Mac"
      paired={false}
      onStart={vi.fn()}
    />,
  )
  expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy()
  expect((screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement).disabled).toBe(true)
})

it('rechecks the computer after installation and starts the existing setup flow once', async () => {
  const client = setup()
  client.readReadiness = vi
    .fn()
    .mockResolvedValueOnce({ ...ready, claude: { found: false, tooOld: null } })
    .mockResolvedValue(ready)
  markFirstRun()
  try {
    renderWith(<WelcomeScreen />, client, '/welcome')
    await screen.findByText('Install')
    expect((screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await screen.findByText('Ready')
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/t/${SETUP_THREAD_ID}`))
  } finally {
    resetFirstRun()
  }
})

it('starts setup when the owner opens Welcome in a new tab', async () => {
  resetFirstRun()
  const client = setup()
  client.readReadiness = vi.fn().mockResolvedValue(ready)
  try {
    renderWith(<WelcomeScreen />, client, '/welcome')
    await screen.findByText('Ready')
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/t/${SETUP_THREAD_ID}`))
  } finally {
    resetFirstRun()
  }
})

it('drops a ready result when the connection goes offline', async () => {
  const client = setup()
  renderWith(<WelcomeScreen />, client)
  await screen.findByText('Ready')
  act(() => client.store.setState({ connection: 'offline' }))
  expect((screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement).disabled).toBe(true)
})

it('allows a long unbroken folder component to wrap inside its readiness column', () => {
  const folder = `/project-${'w'.repeat(70)}`
  render(<WelcomeRows report={ready} computer="your Mac" folder={folder} paired onStart={vi.fn()} />)
  expect(getComputedStyle(screen.getByText(folder)).overflowWrap).toBe('anywhere')
})
