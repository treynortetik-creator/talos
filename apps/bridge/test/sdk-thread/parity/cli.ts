import { expect } from 'bun:test'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_TIMING } from '@talos-app/protocol'
import { TokenLedger } from '../../../src/usage/token-ledger.ts'
import { writeWake } from '../../../src/worker/files.ts'
import { assistantLine, writeLines } from '../../usage/fixtures.ts'
import { setup, TRIP } from '../../worker-lifecycle/harness.ts'
import { plan } from './plan.ts'

export function cli() {
  const thread = { ...TRIP, idleParkMin: 5 }
  const options = { threads: [thread], saved: () => true }
  let x = setup(options)
  const home = x.home
  thread.cwd = realpathSync(home) // a Mac's temp folder is a link (/var to /private/var); a link would look like a moved folder
  const setPlan = () => x.setPlan((r) => plan(home, r))
  setPlan()
  return {
    home,
    now: () => x.wall(),
    notices: () => x.posts.map(([, text]) => text),
    entry: () => x.file()?.threads.trip,
    async notify(id: string) {
      await x.tick()
      const before = x.hosts.get('trip')?.submitted.length ?? 0
      writeWake(home, {
        v: 1,
        thread_id: 'trip',
        message_ids: [id],
        at: new Date(x.wall()).toISOString(),
        reason: 'message',
        action: 'pointer',
      })
      await x.tick()
      x.ready()
      await x.tick()
      await x.tick()
      return x.host().submitted.slice(before)
    },
    allowed() {
      const args = x.host().launches.at(-1)!.argv
      return JSON.parse(readFileSync(args[args.indexOf('--settings') + 1]!, 'utf8')).permissions.allow as string[]
    },
    environment: () => x.host().launches.at(-1)?.env,
    result(_name: string, _value: unknown) {},
    tool(name: string, _args: Record<string, unknown> = {}) {
      x.host().history = name
    },
    async finish() {
      await x.tick(WORKER_TIMING.busy_window_s + 1)
      await x.tick()
    },
    async idlePark() {
      await x.tick(5 * 60)
      await x.tick()
      expect(x.m.state('trip')).toBe('parking')
      x.host().exit(0)
      await x.tick()
    },
    async restart() {
      x.m.detach()
      x = setup({ ...options, home, hosts: x.hosts })
      setPlan()
      await x.tick()
    },
    resumed: () => x.plans.at(-1)?.resume === true,
    rerun: () => x.plans.at(-1)?.resumeTurn === true,
    async stop() {
      x.host().output = x.wall()
      await x.tick()
      await x.m.stop('trip')
      x.host().exit(0)
      await x.tick()
    },
    async cut() {
      x.host().output = x.wall()
      await x.tick()
      x.host().exit(1)
      await x.tick()
      await x.m.start('trip')
      x.ready()
      await x.tick()
      return { rerun: x.plans.at(-1)?.resumeTurn === true }
    },
    async usage(input: number, output: number) {
      const session = x.m.entry('trip')!.session_id!
      const path = join(home, `${session}.jsonl`)
      writeLines(path, [
        assistantLine({ msg: 1, at: new Date(x.wall()).toISOString(), session, entrypoint: 'cli', input, output }),
      ])
      await this.finish()
      await new TokenLedger({ home, now: () => x.wall() }).backfill('trip', [path])
    },
    close: () => x.m.detach(),
  }
}
