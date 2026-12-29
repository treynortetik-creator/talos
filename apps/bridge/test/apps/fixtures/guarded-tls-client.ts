// Child process for guarded-fetch-tls.test.ts. Runs the shared guarded fetch under the runtime the bridge ships on, against a
// real TLS server whose certificate the parent made trusted through NODE_EXTRA_CA_CERTS (no code seam: the fetch is untouched).
// Prints one JSON object on stdout.
import { createGuardedFetch } from '@talos-app/protocol/guarded-fetch'

const host = process.env.TLS_HOST as string
const port = process.env.TLS_PORT as string
// the name resolves to loopback in this test; the guarded fetch must connect to that address and verify the certificate for the NAME
const f = createGuardedFetch({
  resolve: async () => ['127.0.0.1'],
  allowLoopback: true,
  timeoutMs: 20_000,
})
const base = `https://${host}:${port}`

try {
  const response = await f(`${base}/hello`)
  console.log(JSON.stringify({ ok: response.ok && (await response.text()) === 'hello over tls' }))
} catch {
  console.log(JSON.stringify({ ok: false }))
}
