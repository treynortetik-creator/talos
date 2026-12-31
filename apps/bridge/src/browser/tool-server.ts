// Talos's own start of the agent's browser tools: @playwright/mcp, with a lock in front that holds wherever the entry is used
// and in every permission mode, because the server itself refuses. Only the tools named here exist (not the one that runs any
// program on this computer, nor one a newer version or a page adds), and a file the agent names is written in the page copies'
// folder, never beside it. An upload reads only from the working folder or that folder (the package's rule), and never a file
// known to hold keys (SIGN_IN_FILE) or Talos's own folder. No tab may show a file, the browser's own pages or its control port
// (tool-sweep.ts).
import { readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createConnection } from '@playwright/mcp'
import { SIGN_IN_FILE } from '../guards/key-files.ts'
import { sweep } from './tool-sweep.ts'
import { hubSockBeside, wakeForTool } from './tool-wake.ts'

export const BROWSER_TOOLS = new Set(
  [
    ...['click', 'close', 'console_messages', 'drag', 'drop', 'emulate_media', 'evaluate', 'file_upload', 'fill_form'],
    ...['find', 'handle_dialog', 'hover', 'navigate', 'navigate_back', 'network_request', 'network_requests'],
    ...['press_key', 'resize', 'select_option', 'snapshot', 'tabs', 'take_screenshot', 'type', 'wait_for'],
  ].map((n) => `browser_${n}`),
)
/** The most the page copies may take up: the tools delete the oldest past this. */
const PAGE_COPIES_MAX_BYTES = 100_000_000

type Message = {
  jsonrpc?: string
  id?: string | number
  method?: string
  params?: { name?: unknown; arguments?: Record<string, unknown>; requestId?: unknown }
  result?: { tools?: Array<{ name: string }>; isError?: boolean; content?: Array<{ type: string; text: string }> }
}

/** The answer a call gets instead of the server's. */
const refusal = (id: Message['id'], text: string): Message => ({
  id,
  ...{ jsonrpc: '2.0' },
  result: { isError: true, content: [{ type: 'text', text }] },
})

/** Folders that hold keys and sign-ins. */
const KEY_FOLDERS = /[/\\]\.(?:ssh|aws|gnupg|kube|docker|git)[/\\]/i

/**
 * Not for upload: a path that is not absolute (the server might read it from somewhere else than was looked at here), a folder
 * (it goes with all it holds), a file known to hold keys, and Talos's own folder (the page copies apart), by the name given and by
 * where it leads.
 */
function keptFromUpload(path: string, out: string): boolean {
  if (!isAbsolute(path)) return true
  const talos = dirname(dirname(out))
  let real = resolve(path)
  try {
    real = realpathSync(real)
    if (statSync(real).isDirectory()) return true
  } catch {}
  return [resolve(path), real].some(
    (p) =>
      SIGN_IN_FILE.test(basename(p)) ||
      KEY_FOLDERS.test(p) ||
      (`${p}${sep}`.startsWith(`${talos}${sep}`) && !p.startsWith(`${out}${sep}`)),
  )
}

/** A request on its way in: what the server gets, or the answer it gets instead. */
export function lockedRequest(m: Message, out: string): { pass: Message } | { refuse: Message } {
  if (m.method !== 'tools/call') return { pass: m }
  const no = { refuse: refusal(m.id, 'Talos does not allow this browser call.') }
  if (typeof m.params?.name !== 'string' || !BROWSER_TOOLS.has(m.params.name)) return no
  // `_meta` is the package's own side door: it moves the folder that paths are read from
  const { _meta, ...args } = m.params.arguments ?? {}
  const { paths, filename: file } = args
  const passed = { ...m, params: { name: m.params.name, arguments: args } }
  if (Array.isArray(paths) && paths.some((p) => typeof p === 'string' && keptFromUpload(p, out))) return no
  if (typeof file !== 'string' || file === '') return { pass: passed }
  const name = basename(file)
  if (name === '' || name === '.' || name === '..') return no
  return { pass: { ...passed, params: { ...passed.params, arguments: { ...args, filename: join(out, name) } } } }
}

/** An answer on its way out: a list of tools shows only ours. */
export function lockedAnswer(m: Message): Message {
  const tools = m.result?.tools
  return tools ? { ...m, result: { ...m.result, tools: tools.filter((t) => BROWSER_TOOLS.has(t.name)) } } : m
}

const NOT_RUNNING =
  "The Talos browser isn't running, so nothing was done. If it was removed, install it again in the Browser panel. Otherwise try again in a moment."
const ANSWER_THE_BOX = 'A page is showing a message box. Answer it first with browser_handle_dialog.'
const HELD_BACK =
  "A tab was on a page the agent may not read (a file on this computer, or the browser's own controls). Talos closed it and held back the result."

/** How long one session's call keeps the others out at most: a call that never ends must not shut them out for good. */
const HOLD_MAX_MS = 60_000

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Waits until no other session has a call under way, and returns what ends this one's hold. Each session has a server of its
 * own and they share the tabs: the look after a call proves nothing when another session closed the tab in between.
 */
export async function holdBrowser(lock: string): Promise<() => void> {
  const mine = `${process.pid} ${Math.random()}`
  for (;;) {
    try {
      writeFileSync(lock, mine, { flag: 'wx' })
      return () => {
        try {
          if (readFileSync(lock, 'utf8') === mine) unlinkSync(lock)
        } catch {}
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return () => {}
    }
    try {
      const holder = Number(readFileSync(lock, 'utf8').split(' ')[0])
      if (Date.now() - statSync(lock).mtimeMs > HOLD_MAX_MS || (holder && !alive(holder))) unlinkSync(lock)
    } catch {}
    await new Promise((r) => setTimeout(r, 25))
  }
}

/** The page copies a held-back call wrote: they can hold what it was not to read. */
function dropCopies(out: string, since: number): void {
  for (const name of readdirSync(out)) {
    try {
      const file = join(out, name)
      if (statSync(file).mtimeMs >= since) unlinkSync(file)
    } catch {}
  }
}

async function serve(cdpEndpoint: string, out: string): Promise<void> {
  // the config given here is all of it: no PLAYWRIGHT_MCP_* variable or config file can open file access
  const server = await createConnection({
    // the control port by any name; a redirect passes this, which is what the sweep is for
    network: { blockedOrigins: [`*:${new URL(cdpEndpoint).port}`] },
    browser: { cdpEndpoint },
    outputDir: out,
    outputMaxSize: PAGE_COPIES_MAX_BYTES,
    filePaths: 'absolute',
  })
  const stdio = new StdioServerTransport()
  // one call at a time, here and in every other session, so that none runs between another's work and the look after it
  let turn = Promise.resolve()
  const running = new Map<Message['id'], { since: number; done(): void }>()
  // stopped while it waited for its turn: it must not act afterwards
  const stopped = new Set<unknown>()
  // a message box that a call of this session opened is this session's to answer
  let ownBox = false
  const link: Parameters<typeof server.connect>[0] = {
    start: () => {
      stdio.onmessage = (raw) => {
        const r = lockedRequest(raw as Message, out)
        if ('refuse' in r) {
          if (r.refuse.id !== undefined) void stdio.send(r.refuse as typeof raw)
          return
        }
        const m = r.pass
        const pass = () => link.onmessage?.(m as typeof raw)
        if (m.method === 'notifications/cancelled') {
          stopped.add(m.params?.requestId)
          running.get(m.params?.requestId as Message['id'])?.done()
        }
        if (m.method !== 'tools/call') return void pass()
        turn = turn.then(async () => {
          if (stopped.delete(m.id)) return
          // Before the hold: a slow start must not use up the time a call may keep the others out. No answer (the bridge is
          // restarting) is no reason to refuse: the look below says whether the browser is there.
          const browser = await wakeForTool(hubSockBeside(dirname(out)), process.env.TALOS_APP_WORKER_THREAD)
          const release = await holdBrowser(join(dirname(out), 'calls.lock'))
          try {
            if (stopped.delete(m.id)) return
            let before = await sweep(cdpEndpoint)
            // any other silent tab would keep every session out for good
            if (before === 'busy' && !ownBox && m.params?.name !== 'browser_handle_dialog')
              before = await sweep(cdpEndpoint, true)
            if (before === 'clean') ownBox = false
            const why =
              before === 'down'
                ? NOT_RUNNING
                : before === 'cleared'
                  ? HELD_BACK
                  : before === 'busy' && m.params?.name !== 'browser_handle_dialog'
                    ? ANSWER_THE_BOX
                    : null
            if (stopped.delete(m.id)) return
            if (why) return stdio.send(refusal(m.id, why) as typeof raw)
            await new Promise<void>((done) => {
              running.set(m.id, { since: Date.now() - 20, done })
              pass()
            })
            running.delete(m.id)
          } finally {
            browser?.destroy()
            release()
          }
        })
      }
      stdio.onclose = () => link.onclose?.()
      stdio.onerror = (e) => link.onerror?.(e)
      return stdio.start()
    },
    send: async (raw) => {
      let m = lockedAnswer(raw as Message)
      const call = m.method === undefined ? running.get(m.id) : undefined
      if (call) {
        const after = await sweep(cdpEndpoint)
        ownBox = after === 'busy' && JSON.stringify(m.result ?? '').includes('browser_handle_dialog')
        if (after === 'down' || after === 'cleared') {
          dropCopies(out, call.since)
          m = refusal(m.id, after === 'down' ? NOT_RUNNING : HELD_BACK)
        }
      }
      await stdio.send(m as typeof raw)
      call?.done()
    },
    close: () => stdio.close(),
  }
  await server.connect(link)
  // the open line to the browser would otherwise keep this process alive after the session is gone
  process.stdin.on('end', () => process.exit(0))
}

const [endpoint, out] = process.argv.slice(2)
if (import.meta.main && endpoint && out) await serve(endpoint, out)
