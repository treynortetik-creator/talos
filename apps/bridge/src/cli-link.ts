// The CLI's side of hub.sock (R0754 step 1): a `talos-app` command that used to sign with bridge.key now asks the live bridge for
// one named operation (cli-ops.ts) and the bridge signs. Nothing here loads a key. With no live bridge the command says so in
// plain words and sends nothing.
import { existsSync } from 'node:fs'
import { createConnection } from 'node:net'
import type { Frame } from '@talos-app/protocol'
import { type CliResult, newCliId } from './cli-ops.ts'
import { type RelayHttp, RelayHttpError } from './relay-http.ts'
import { AnswerLostError, BridgeNotRunningError, type DurableResult, type Transport } from './transport.ts'

/** Past this with no answer from a bridge that took the line, the answer is lost: the relay call itself waits 15 s. */
const ANSWER_WAIT_MS = 45_000

/** The bridge answered, and refused or could not do it (not the relay: that is a `RelayHttpError`). */
export class BridgeRefusedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** A thread session's own proof, as its hooks give it; with it the bridge lets the caller post only into that thread. */
export type ThreadProof = { thread_id: string; pid: number; nonce: string }

export type CallOptions = {
  timeoutMs?: number
  proof?: ThreadProof
  /** Run from a real terminal (the flag agent-cli.ts judges by); sent so the hub's outside-text rule treats it the same way. */
  terminal?: boolean
  /** Where the bridge's notice goes when it let the command through with a warning (default: stderr). */
  onWarning?: (line: string) => void
}

/** The proof a command run inside a thread session carries (the session's own env); none for Main or the owner's terminal. */
export function proofFromEnv(env: { workerThread?: string; workerNonce?: string }): ThreadProof | undefined {
  return env.workerThread && env.workerNonce
    ? { thread_id: env.workerThread, pid: process.pid, nonce: env.workerNonce }
    : undefined
}

/** A thread session's proof for the bridge, when this process runs inside one. */
export const proofOpts = (env: { workerThread?: string; workerNonce?: string }): CallOptions => {
  const proof = proofFromEnv(env)
  return proof ? { proof } : {}
}

/**
 * Asks the live bridge on `sockPath` for operation `op`. Returns the answer's data. Throws `BridgeNotRunningError` when nothing
 * answers (no socket, refused, closed without an answer, not live), `RelayHttpError` when the relay refused the bridge's call, and
 * `BridgeRefusedError` for any other refusal.
 */
export async function callBridge(
  sockPath: string,
  op: string,
  args: Record<string, unknown>,
  o: CallOptions = {},
): Promise<unknown> {
  if (!existsSync(sockPath)) throw new BridgeNotRunningError()
  const id = newCliId()
  // what a missing answer means: before the line was written the bridge never had it (not running); after, it may have acted
  let written = false
  const result = await new Promise<CliResult | undefined>((resolve) => {
    let buf = ''
    let done = false
    const finish = (r: CliResult | undefined) => {
      if (done) return
      done = true
      clearTimeout(timer)
      sock.destroy()
      resolve(r)
    }
    const sock = createConnection(sockPath)
    const timer = setTimeout(() => finish(undefined), o.timeoutMs ?? ANSWER_WAIT_MS)
    sock.setEncoding('utf8')
    sock.on('connect', () => {
      sock.write(
        `${JSON.stringify({ t: 'cli', id, op, args, ...o.proof, ...(o.terminal ? { terminal: true } : {}) })}\n`,
      )
      written = true
    })
    sock.on('data', (chunk: string) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      try {
        const m = JSON.parse(buf.slice(0, nl)) as CliResult
        finish(m.t === 'cli_result' && m.id === id ? m : undefined)
      } catch {
        finish(undefined)
      }
    })
    sock.on('error', () => finish(undefined))
    sock.on('close', () => finish(undefined))
  })
  if (!result) throw written ? new AnswerLostError() : new BridgeNotRunningError()
  if (result.warning) (o.onWarning ?? ((l: string) => process.stderr.write(`${l}\n`)))(result.warning)
  if (result.ok) {
    return result.data
  }
  if (result.code === 'not_live') throw new BridgeNotRunningError()
  if (result.relay)
    throw new RelayHttpError(result.relay.status, result.relay.message, result.relay.detail, result.relay.server_date)
  throw new BridgeRefusedError(result.code, result.message)
}

/** The relay calls a command-line command may ask the bridge to make. */
export type RelayCalls = Pick<
  RelayHttp,
  | 'getDigest'
  | 'revokeDevice'
  | 'requeueBugReport'
  | 'createShareToken'
  | 'revokeShareToken'
  | 'createPeer'
  | 'listPeers'
  | 'deletePeer'
  | 'mintPeerLink'
  | 'getPeerLink'
  | 'rotatePeer'
>

/** The relay calls a command may make, each one an operation the live bridge signs. Same names and answers as `RelayHttp`. */
export class BridgeRelay implements RelayCalls {
  constructor(
    private readonly sockPath: string,
    private readonly o: CallOptions = {},
  ) {}

  private call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    return callBridge(this.sockPath, op, args, this.o) as Promise<T>
  }

  getDigest(since?: string) {
    return this.call<unknown>('digest', since ? { since } : {})
  }
  revokeDevice(id: string) {
    return this.call<Awaited<ReturnType<RelayHttp['revokeDevice']>>>('devices_revoke', { id })
  }
  requeueBugReport(id: string) {
    return this.call<Awaited<ReturnType<RelayHttp['requeueBugReport']>>>('bug_requeue', { id })
  }
  createShareToken(a: Parameters<RelayHttp['createShareToken']>[0]) {
    return this.call<Awaited<ReturnType<RelayHttp['createShareToken']>>>('share_mint', {
      label: a.label,
      device_id: a.device_id,
      files: a.scopes.includes('files'),
    })
  }
  async revokeShareToken(id: string) {
    return (await this.call<{ revoked: boolean }>('share_revoke', { id })).revoked
  }
  createPeer(a: Parameters<RelayHttp['createPeer']>[0]) {
    return this.call<Awaited<ReturnType<RelayHttp['createPeer']>>>('peer_create', a)
  }
  listPeers() {
    return this.call<Awaited<ReturnType<RelayHttp['listPeers']>>>('peer_list')
  }
  async deletePeer(name: string) {
    await this.call('peer_delete', { name })
  }
  mintPeerLink(name: string) {
    return this.call<Awaited<ReturnType<RelayHttp['mintPeerLink']>>>('peer_link_mint', { name })
  }
  getPeerLink(name: string) {
    return this.call<Awaited<ReturnType<RelayHttp['getPeerLink']>>>('peer_link_get', { name })
  }
  rotatePeer(name: string) {
    return this.call<Awaited<ReturnType<RelayHttp['rotatePeer']>>>('peer_rotate', { name })
  }
}

/** A headless command's way to send a message: the live bridge sends it (op `reply`); this process holds no key. */
export class BridgeTransport implements Transport {
  readonly live = false
  constructor(
    private readonly sockPath: string,
    private readonly o: CallOptions = {},
  ) {}

  async sendDurable(frame: Frame): Promise<DurableResult> {
    return (await callBridge(this.sockPath, 'reply', { frame }, this.o)) as DurableResult
  }

  sendEphemeral(): boolean {
    return false
  }
}
