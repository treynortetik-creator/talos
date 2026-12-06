// The remote terminal's list of what can be opened (src/features/terminal/remote/targets.ts). An SDK thread has no pane of its own until the owner
// opens one, so it is offered whether or not it is running; the bridge flips it to the CLI when the owner taps (SDK W4).
import { describe, expect, it } from 'vitest'
import { terminalTargets } from '../../src/features/terminal/remote/targets.ts'
import { endedWords } from '../../src/features/terminal/remote/words.ts'

const t = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), ...extra }) as never
const status = (...live: string[]) => ({ threads: live.map((thread_id) => ({ thread_id, state: 'live' })) }) as never

describe('terminalTargets', () => {
  it('Main first, then threads whose own session is running', () => {
    expect(terminalTargets(status('a'), [t('a'), t('b')], 'Main').map((x) => x.id)).toEqual(['main', 'a'])
  })

  it('an sdk thread with its own session is offered even when it is parked', () => {
    const sdk = t('trip', { session: 'dedicated', runtime: 'sdk' })
    expect(terminalTargets(status(), [sdk, t('b')], 'Main').map((x) => x.id)).toEqual(['main', 'trip'])
  })

  it('offers a parked thread whose runtime comes from the Mac default', () => {
    const reported = { threads: [{ thread_id: 'trip', state: 'parked' as const, runtime: 'sdk' as const }] }
    expect(terminalTargets(reported, [t('trip', { session: 'dedicated' })], 'Main').map((x) => x.id)).toEqual([
      'main',
      'trip',
    ])
  })

  it('an sdk thread is listed once when it is also running', () => {
    const sdk = t('trip', { session: 'dedicated', runtime: 'sdk' })
    expect(terminalTargets(status('trip'), [sdk], 'Main').map((x) => x.id)).toEqual(['main', 'trip'])
  })

  it('an archived sdk thread is not offered', () => {
    const sdk = t('trip', { session: 'dedicated', runtime: 'sdk', archived: true })
    expect(terminalTargets(status(), [sdk], 'Main').map((x) => x.id)).toEqual(['main'])
  })
})

describe('switching', () => {
  it('has words that say to tap again', () => {
    expect(endedWords('switching')).toContain('again')
  })
})
