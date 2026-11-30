// R1-5: the ntfy sink, through the real fetch to a local HTTP server, so header validation is the real one. An agent
// name outside Latin-1 used to make fetch throw a TypeError on the Title header, and every ntfy alert failed.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { createNtfySink } from '../../src/core/alerts-ntfy.ts'
import type { Logger } from '../../src/services.ts'

let server: Server | null = null
afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()))
  server = null
})

async function sink(status: number) {
  const hits: Array<{ headers: IncomingHttpHeaders; body: string }> = []
  server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (d: string) => {
      body += d
    })
    req.on('end', () => {
      hits.push({ headers: req.headers, body })
      res.statusCode = status
      res.end()
    })
  })
  await new Promise<void>((done) => server?.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/topic`
  return { url, hits }
}

function recordingLog() {
  const warns: Array<{ obj: object | string; msg: string }> = []
  const log: Logger = {
    debug() {},
    info() {},
    warn: (obj, msg) => void warns.push({ obj, msg: msg ?? '' }),
    error() {},
    child: () => log,
  }
  return { log, warns }
}

/** RFC 2047 encoded-word decoding, as ntfy does for its headers. */
function decodeWord(v: string): string {
  const m = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]*)\?=$/.exec(v)
  return m ? Buffer.from(m[1] ?? '', 'base64').toString('utf8') : v
}

describe('ntfy sink (R1-5)', () => {
  it('sends an alert for an agent name outside Latin-1, with the name intact once decoded', async () => {
    const s = await sink(200)
    const { log, warns } = recordingLog()
    const ok = await createNtfySink({ url: s.url, log }).send('Your relay needs a look', 'Ζεύς 🛠')
    expect(ok).toBe(true)
    expect(s.hits).toHaveLength(1)
    const title = String(s.hits[0]?.headers.title)
    expect(title).toMatch(/^=\?UTF-8\?B\?/)
    expect(decodeWord(title)).toBe('Ζεύς 🛠')
    expect(s.hits[0]?.body).toBe('Your relay needs a look')
    expect(warns).toEqual([])
  })

  it('keeps a plain ASCII name as it is', async () => {
    const s = await sink(200)
    const { log } = recordingLog()
    expect(await createNtfySink({ url: s.url, log }).send('x', 'Main')).toBe(true)
    expect(s.hits[0]?.headers.title).toBe('Main')
  })

  it('a name with a line break cannot split the header', async () => {
    const s = await sink(200)
    const { log } = recordingLog()
    expect(await createNtfySink({ url: s.url, log }).send('x', 'a\r\nTags: evil')).toBe(true)
    expect(s.hits[0]?.headers.tags).toBe('warning')
    expect(decodeWord(String(s.hits[0]?.headers.title))).toBe('a\r\nTags: evil')
  })

  it('a failed send is logged and reported as not sent', async () => {
    const s = await sink(500)
    const { log, warns } = recordingLog()
    expect(await createNtfySink({ url: s.url, log }).send('x', 'Ζεύς 🛠')).toBe(false)
    expect(warns.map((w) => w.msg)).toEqual(['ntfy alert failed'])
    expect(JSON.stringify(warns)).not.toContain(s.url)
  })
})
