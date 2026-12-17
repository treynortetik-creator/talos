import { expect, it } from 'bun:test'
import { createServer } from 'node:net'
import {
  type ConnectFn,
  connectOnce,
  ReachProbe,
  type ReachTarget,
  reachTarget,
} from '../../src/supervisor/api-reach.ts'

const direct: ReachTarget = { host: 'api.anthropic.com', port: 443, tls: true }

it('judges the host from the base url, the proxy and the provider, and skips what it cannot judge', () => {
  expect(reachTarget({})).toEqual(direct)
  expect(reachTarget({ ANTHROPIC_BASE_URL: 'https://gateway.example.test:8443/v1' })).toEqual({
    host: 'gateway.example.test',
    port: 8443,
    tls: true,
  })
  // a proxy: the connection goes to the proxy host, plain for an http proxy and with TLS for an https one
  expect(reachTarget({ HTTPS_PROXY: `http://user:pw${'@'}proxy.example.test:3128` })).toEqual({
    host: 'proxy.example.test',
    port: 3128,
    tls: false,
  })
  expect(reachTarget({ https_proxy: 'https://proxy.example.test' })).toEqual({
    host: 'proxy.example.test',
    port: 443,
    tls: true,
  })
  expect(reachTarget({ HTTPS_PROXY: 'http://a.example.test:1', https_proxy: 'http://b.example.test:2' })?.host).toBe(
    'a.example.test',
  )
  // a host the proxy rules leave out is reached directly
  expect(reachTarget({ HTTPS_PROXY: 'http://p.example.test:1', NO_PROXY: 'localhost,.anthropic.com' })).toEqual(direct)
  // cannot be judged: no probe at all
  for (const env of [
    { HTTPS_PROXY: 'socks5://p.example.test:1080' },
    { HTTPS_PROXY: 'not a url' },
    { HTTPS_PROXY: 'proxy.example.test:3128' },
    // HTTP_PROXY without HTTPS_PROXY: which route Main takes cannot be judged
    { HTTP_PROXY: 'http://proxy.example.test:3128' },
    { http_proxy: 'http://proxy.example.test:3128' },
    { ALL_PROXY: 'socks5://p.example.test:1080' },
    { CLAUDE_CODE_USE_BEDROCK: '1' },
    { CLAUDE_CODE_USE_VERTEX: 'true' },
    { CLAUDE_CODE_USE_FOUNDRY: '1' },
    { ANTHROPIC_BASE_URL: 'http://plain.example.test' },
    { ANTHROPIC_BASE_URL: '::' },
  ])
    expect(reachTarget(env)).toBeUndefined()
  // an https proxy beside an http one: the https one is Main's route
  expect(reachTarget({ HTTPS_PROXY: 'http://a.example.test:1', HTTP_PROXY: 'http://b.example.test:2' })?.host).toBe(
    'a.example.test',
  )
  // a provider switched off by 0 is not a provider
  expect(reachTarget({ CLAUDE_CODE_USE_BEDROCK: '0' })).toEqual(direct)
})

const probeWith = (answers: boolean[]) => {
  const calls: ReachTarget[] = []
  const connect: ConnectFn = async (t) => {
    calls.push(t)
    return answers.shift() ?? false
  }
  return { calls, probe: new ReachProbe(connect) }
}
const ask = (probe: ReachProbe, now: number, over: Partial<Parameters<ReachProbe['check']>[0]> = {}) =>
  probe.check({ outstanding: true, now, lastOutput: 100, env: () => ({}), ...over })

it('probes after 15 s of silence, calls it down on the second failure 5 s later, then rechecks every 10 s', async () => {
  const { probe, calls } = probeWith([false, false, false, true])
  expect(await ask(probe, 114)).toBeUndefined()
  expect(await ask(probe, 115)).toBeUndefined() // the first failure alone says nothing
  expect(await ask(probe, 119)).toBeUndefined()
  expect(await ask(probe, 120)).toBe('down')
  expect(await ask(probe, 129)).toBeUndefined()
  expect(await ask(probe, 130)).toBe('down')
  expect(await ask(probe, 140)).toBe('up')
  expect(calls).toHaveLength(4)
  // reached once: no more probes in this silence, however long it lasts
  expect(await ask(probe, 700)).toBeUndefined()
  expect(calls).toHaveLength(4)
  // output ends the silence; the next one starts afresh
  probe.reset()
  expect(await ask(probe, 705, { lastOutput: 705 })).toBeUndefined()
  expect(await ask(probe, 721, { lastOutput: 705 })).toBeUndefined()
  expect(await ask(probe, 726, { lastOutput: 705 })).toBe('down')
})

it('a failure followed by a success is never down', async () => {
  const { probe } = probeWith([false, true])
  expect(await ask(probe, 115)).toBeUndefined()
  expect(await ask(probe, 120)).toBe('up')
})

it('makes no probe with no turn outstanding or a target it cannot judge', async () => {
  const { probe, calls } = probeWith([false])
  expect(await ask(probe, 500, { outstanding: false })).toBeUndefined()
  expect(await ask(probe, 500, { env: () => ({ HTTPS_PROXY: 'socks5://p.example.test:1' }) })).toBeUndefined()
  expect(calls).toHaveLength(0)
})

it('drops an answer that arrives after output reset the probe', async () => {
  const late = Promise.withResolvers<boolean>()
  const probe = new ReachProbe(() => late.promise)
  const first = ask(probe, 120)
  probe.reset()
  late.resolve(false)
  expect(await first).toBeUndefined()
})

it('makes no probe when the settings could not be read (no environment)', async () => {
  const { probe, calls } = probeWith([false])
  expect(await ask(probe, 500, { env: () => undefined })).toBeUndefined()
  expect(calls).toHaveLength(0)
})

it('reads the environment only when a check is due', async () => {
  const { probe } = probeWith([true])
  let reads = 0
  const env = () => {
    reads++
    return {}
  }
  await ask(probe, 110, { env })
  expect(reads).toBe(0)
  await ask(probe, 116, { env })
  expect(reads).toBe(1)
})

it('reads the environment at most once per 10 s while the route cannot be judged', async () => {
  const { probe, calls } = probeWith([false])
  let reads = 0
  const env = () => {
    reads++
    return undefined
  }
  for (let t = 115; t < 135; t++) await ask(probe, t, { env })
  expect(reads).toBe(2)
  expect(calls).toHaveLength(0)
})

it('treats a connect that throws as a failed check', async () => {
  const probe = new ReachProbe(async () => {
    throw new Error('boom')
  })
  expect(await ask(probe, 120)).toBeUndefined()
  expect(await ask(probe, 125)).toBe('down')
})

it('connectOnce reaches a listening port, fails on a closed one and on one that never answers TLS', async () => {
  const server = createServer((s) => s.on('error', () => {}))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  try {
    expect(await connectOnce({ host: '127.0.0.1', port, tls: false }, 2000)).toBe(true)
    // plain TCP server never completes a TLS handshake: the limit turns it into false
    expect(await connectOnce({ host: '127.0.0.1', port, tls: true }, 100)).toBe(false)
  } finally {
    server.close()
  }
  expect(await connectOnce({ host: '127.0.0.1', port, tls: false }, 2000)).toBe(false)
})
