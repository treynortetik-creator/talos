// Run by Claude Code as the `talos-nyx` server's headersHelper: asks this Mac's live bridge for the agent's Nyx header and prints it.
// It prints nothing and exits 1 on any refusal, so Claude Code connects with no header and Nyx says 401. No token is ever stored.
import { createConnection } from 'node:net'
import { join } from 'node:path'

const flag = (name: string) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const home = flag('--home')
const agent = flag('--agent')
if (!home || !agent) process.exit(1)
const id = `h${process.pid}`
const sock = createConnection(join(home, 'run', 'hub.sock'))
const gone = setTimeout(() => process.exit(1), 8000)
let buf = ''
sock.setEncoding('utf8')
sock.on('error', () => process.exit(1))
sock.on('connect', () => sock.write(`${JSON.stringify({ t: 'nyx_header', id, agent })}\n`))
sock.on('data', (chunk: string) => {
  buf += chunk
  const nl = buf.indexOf('\n')
  if (nl < 0) return
  clearTimeout(gone)
  try {
    const r = JSON.parse(buf.slice(0, nl)) as { id?: unknown; ok?: unknown; token?: unknown }
    if (r.id === id && r.ok === true && typeof r.token === 'string') {
      process.stdout.write(`${JSON.stringify({ Authorization: `Bearer ${r.token}` })}\n`)
      process.exit(0)
    }
  } catch {
    // a garbled answer is a refusal
  }
  process.exit(1)
})
