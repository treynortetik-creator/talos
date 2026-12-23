// A stand-in for the live bridge's side of hub.sock, for tests of `talos-app` commands that no longer sign (R0754): it answers
// `cli` lines with the REAL operations (cli-ops.ts), signed with the key in the test's home, against the test's relay. The
// command under test never loads that key; this stand-in does, as the bridge would.
import { mkdirSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { CliLine, runCliOp } from '../src/cli-ops.ts'
import { paths } from '../src/config.ts'
import { DeviceStore } from '../src/devices.ts'
import { loadKeyFile } from '../src/keys.ts'
import { MediaStore } from '../src/media.ts'
import { RelayHttp } from '../src/relay-http.ts'

export async function startCliHubStub(home: string, relayUrl: string): Promise<{ stop(): Promise<void> }> {
  const p = paths(home)
  const key = await loadKeyFile(p.bridgeKey)
  if (!key) throw new Error('the stub bridge needs a key in the test home')
  const http = new RelayHttp(relayUrl, () => key)
  const devices = new DeviceStore(p.devicesJson)
  const media = new MediaStore(p, http)
  mkdirSync(p.hubDir, { recursive: true, mode: 0o700 })
  const server: Server = createServer((s) => {
    let buf = ''
    s.setEncoding('utf8')
    s.on('data', async (d: string) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      const m = CliLine.parse(JSON.parse(buf.slice(0, nl)))
      const r = await runCliOp(
        {
          http,
          devices,
          revokeDevice: (id) => http.revokeDevice(id),
          keyInfo: () => ({ publicKeyB64: key.publicKeyB64, keyId: key.keyId }),
          settingsLocked: () => false,
          now: () => Date.now(),
          threadProblem: () => undefined,
          uploadFile: (path, o) => media.upload(path, { ...o, sender: { worker: false } }),
          sendDurable: async (f) => {
            const res = await http.post(f as never)
            return { state: 'acked', ...(res.ack.seq !== undefined ? { seq: res.ack.seq } : {}) }
          },
        },
        m.id,
        m.op,
        m.args,
      )
      s.end(`${JSON.stringify(r)}\n`)
    })
  })
  await new Promise<void>((r) => server.listen(p.hubSock, () => r()))
  return { stop: () => new Promise<void>((r) => server.close(() => r())) }
}
