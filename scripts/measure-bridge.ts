// node scripts/measure-bridge.ts, from the root. Count compressed registry response bodies, excluding headers and TLS.
// Two empty homes, the same manifests. Only the second tree has the first-setup helper.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, globSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { get } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

async function measure(firstSetup: boolean) {
  const home = mkdtempSync(join(tmpdir(), 'bridge-bytes-'))
  const tree = join(home, 'tree')
  const lists = { requests: 0, bytes: 0 }
  const archives = { requests: 0, bytes: 0 }
  const server = createServer((req, res) => {
    const path = req.url ?? ''
    if (req.method !== 'GET' || !/^\/[\w@%./-]+$/.test(path)) return res.writeHead(400).end()
    const counter = path.endsWith('.tgz') ? archives : lists
    counter.requests++
    const headers = {
      accept: req.headers.accept ?? '*/*',
      'accept-encoding': req.headers['accept-encoding'] ?? 'identity',
    }
    get({ hostname: 'registry.npmjs.org', path, headers }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers)
      reply.on('data', (chunk) => {
        counter.bytes += chunk.length
      })
      reply.pipe(res)
    }).on('error', () => res.writeHead(502).end())
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('No port')
    writeFileSync(join(home, '.bunfig.toml'), `[install]\nregistry = "http://127.0.0.1:${address.port}/"\n`)
    const files = globSync(['package.json', 'apps/*/package.json', 'packages/*/package.json', 'e2e/package.json'])
    files.push('pnpm-lock.yaml', 'pnpm-workspace.yaml', 'scripts/install-js.sh')
    if (firstSetup) files.push('scripts/bridge.lock', 'scripts/install-bridge.mjs')
    for (const f of files) {
      mkdirSync(dirname(join(tree, f)), { recursive: true })
      copyFileSync(f, join(tree, f))
    }
    const command = firstSetup
      ? 'bun --no-env-file scripts/install-bridge.mjs'
      : 'REPO=$PWD; . scripts/install-js.sh && js_install'
    const child = spawn('/bin/bash', ['-c', command], {
      cwd: tree,
      stdio: 'inherit',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        BUN_INSTALL_CACHE_DIR: join(home, 'cache'),
        TALOS_APP_HOME: join(home, 'app'),
        TALOS_AGENT_DIR: join(home, 'agent'),
        CLAUDE_CONFIG_DIR: join(home, 'config'),
        TALOS_JS_RUNTIME: 'bun',
        TALOS_INSTALL_OS: 'Darwin',
      },
    })
    const [status] = await once(child, 'exit')
    console.log(firstSetup ? 'Bridge lock' : 'Workspace lock', { lists, archives, bytes: lists.bytes + archives.bytes })
    if (status !== 0 || !archives.requests || (firstSetup && lists.requests))
      throw Error('Check the install and registry counts')
    return { requests: lists.requests + archives.requests, bytes: lists.bytes + archives.bytes }
  } finally {
    server.close()
    rmSync(home, { recursive: true, force: true })
  }
}
const before = await measure(false)
const after = await measure(true)
const bytes = before.bytes - after.bytes
console.log('Saved', { requests: before.requests - after.requests, bytes, secondsAt20Mbps: (bytes * 8) / 20_000_000 })
