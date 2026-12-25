// `talos-app enroll`: a one-use setup link for a new device, then the owner's y/N on the four words the device shows.
//   - Text mode (a person at a terminal): the link, a QR of it, and the question `Pin "<name>" [four words]? [y/N]`.
//   - `--json` (a program in front of a person, e.g. the Windows tray): one JSON object per line on stdout, each with an
//     `event`, and exactly one answer line read from stdin, `y` for yes; anything else, or stdin closing, is no. The four
//     words still come from the live bridge's record of the device, never from the program. The events and their order
//     are a contract (docs/bridge.md, "Enroll from a program").
// The y/N is the security step: the relay cannot pin a device, only this Mac or PC's answer can.
import { writeSync } from 'node:fs'
import { parseArgs } from 'node:util'
import {
  bridgeKeyFingerprintFromB64,
  deriveEnrollAuth,
  encodedMacName,
  enrollAuthHash,
  enrollCodeId,
  fingerprintWords,
  formatEnrollLink,
  newEnrollCode,
  PGP_EVEN_WORDS,
  PGP_ODD_WORDS,
} from '@talos-app/protocol'
import { type BridgeEnv, paths } from './config.ts'
import { DeviceStore } from './devices.ts'
import { EnrollFiles, type PendingCode } from './enroll-files.ts'
import { cleanDeviceName } from './enrollment.ts'
import { ensureDir } from './fsutil.ts'
import type { RelayHttp } from './relay-http.ts'
import { RelayHttpError } from './relay-http.ts'

/** What enroll needs of the CLI: kept here as parameters so this file does not import cli-main (which imports it). */
export type EnrollCli = {
  http(): Promise<Pick<RelayHttp, 'enroll' | 'descriptor'>>
  /** This bridge's public key (what the relay pins as BRIDGE_PUBKEY), base64url. The public half only. */
  bridgeKeyB64(): Promise<string>
  relayUrl(): string
  /** The live bridge, in words: `ok`, or why nobody can pin a device right now. */
  bridge(): { level: string; text: string }
  renderQr(text: string): Promise<string[] | undefined>
  keyRefusedHint(e: RelayHttpError): Promise<string>
  /** A usage or relay failure, as the CLI reports it (exit 1). */
  fail(message: string): Error
  /** Whether the link may carry `fp=` (default ENROLL_LINK_FP); the tests turn it on to cover that path. */
  linkFp?: boolean
  /** This Mac's name for the phone's list (the link carries it; nothing logs it). */
  macName?(): string
}

/**
 * On since the saved web bundle (docs/OLD-CLIENT.md) reads `fp` (BYOR phase 2): a relay that answers its descriptor gets
 * `&fp=` in the link. Off gives the plain link and asks for no descriptor, the link before phase 2.
 */
export const ENROLL_LINK_FP = true
/** The line in front of the Mac's name (percent-encoded) for the Mac app's phone QR (EnrollOutput.swift reads it by these exact words). */
export const NAME_LABEL = 'Mac name for the Talos phone app: '
export type EnrollIO = {
  out(line: string): void
  prompt(question: string): Promise<string>
  /** True once `prompt` gave up because the input closed, not because somebody pressed Return. */
  inputEnded?(): boolean
  sleep(ms: number): Promise<void>
  now(): number
  /** One JSON event line, written at once (a program reads it through a pipe). Default: a synchronous write to stdout. */
  emit?(line: string): void
  /** Runs `stop` if one of these signals ends the program; returns how to take that back. Default: this process's own. */
  onSignal?(signals: EndSignal[], stop: () => void): () => void
}
type EndSignal = 'SIGTERM' | 'SIGHUP'
const SIGNAL_EXIT: Record<EndSignal, number> = { SIGTERM: 143, SIGHUP: 129 }

export function onProcessSignal(signals: EndSignal[], stop: () => void): () => void {
  const added = signals.map((sig) => {
    const run = () => {
      try {
        stop()
      } finally {
        process.exit(SIGNAL_EXIT[sig])
      }
    }
    process.on(sig, run) // not `once`: a second signal must not end the program half-way through `stop`
    return () => process.off(sig, run)
  })
  return () => {
    for (const off of added) off()
  }
}

const NO_FP_TEXT =
  "This link carries no key fingerprint (the relay's descriptor did not answer). Browsers are fine; the Talos phone app will refuse it: run enroll again."
const OLD_RELAY_TEXT = 'This relay is older than the Talos phone app needs; browsers are fine.'
/** The Mac app reads the first two words (apps/desktop EnrollOutput.swift PinPrompt): change both together. */
export const SIGNED_IN_AGAIN_TEXT = 'Already paired: this device signed in again. There is nothing to confirm.'
const CODE_MS = 10 * 60_000
const PIN_WAIT_MS = 60_000
/** An answer sooner than this after the question was typed ahead, before the words could be read: it is a no. */
const READ_MS = 500
/** How long a stdout that takes nothing may hold up an event before the CLI gives up on it. */
const WRITE_GIVE_UP_MS = 5_000
const yes = (a: string) => /^\s*y(es)?\s*$/i.test(a)
/** `--json`: only exactly `y` is yes (a trailing CR from a Windows pipe allowed). */
const jsonYes = (a: string) => /^y\r?$/.test(a)
/**
 * The four words go into a dialog as they are, so they must be the PGP list's own words, each from its list by position
 * (even, odd, even, odd), exactly: only real words can ever be shown. Letters alone are not enough (an invisible or
 * right-to-left letter is a letter), and A-Z alone refused "Yucatán", so about 2 devices in 256 could not pair.
 */
export const plainWords = (w: readonly string[]) =>
  w.length === 4 && w.every((x, i) => (i % 2 === 0 ? PGP_EVEN_WORDS : PGP_ODD_WORDS).includes(x))

/** The whole line, synchronously; a full non-blocking stdout is waited on in 5 ms naps, then given up on (throws). */
export function writeStdout(line: string, fd = 1) {
  const buf = Buffer.from(`${line}\n`)
  const nap = new Int32Array(new SharedArrayBuffer(4))
  let at = 0
  let waited = 0
  while (at < buf.length) {
    try {
      at += writeSync(fd, buf, at)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EAGAIN' || waited >= WRITE_GIVE_UP_MS) throw e
      Atomics.wait(nap, 0, 0, 5)
      waited += 5
    }
  }
}

/** Always from the device id, as the phone computes them: the confirm file's own copy is never shown. */
const wordsOf = (c: { device_id: string }): string[] => [...fingerprintWords(c.device_id)]

/** The answer to the question asked at `askedAt`, or no: typed ahead, or the question withdrawn meanwhile. */
async function answerFor(
  files: EnrollFiles,
  codeId: string,
  deviceId: string,
  question: string,
  io: EnrollIO,
  isYes: (a: string) => boolean,
  closedCancels = false,
) {
  const askedAt = io.now()
  const line = await io.prompt(question)
  const ok = isYes(line) && io.now() - askedAt >= READ_MS
  // a second device enrolling meanwhile takes the question back (the bridge removes the code's files): nothing to answer
  if (files.readConfirm(codeId)?.device_id !== deviceId) return null
  if (closedCancels && io.inputEnded?.()) {
    files.cancel(codeId)
    return false
  }
  files.writeAnswer(codeId, { yes: ok, device_id: deviceId })
  return ok
}

/** `closedCancels`: the Mac app's own terminal (`--no-qr`). The app ends it by closing it, which can be heard before the signal; its no is an `n`. */
async function promptPending(files: EnrollFiles, codeId: string, io: EnrollIO, closedCancels = false) {
  const c = files.readConfirm(codeId)
  if (!c) return
  const q = `Pin ${JSON.stringify(cleanDeviceName(c.name))} [${wordsOf(c).join(' ')}]? [y/N] `
  const ok = await answerFor(files, codeId, c.device_id, q, io, yes, closedCancels)
  if (ok === null && files.readAgain(codeId)) io.out(SIGNED_IN_AGAIN_TEXT)
  else if (ok === null)
    io.out('This question was withdrawn (another device used the code, or it timed out). Nothing was pinned.')
  else io.out(ok ? 'Answered yes; the live bridge will pin the device.' : 'Answered no; the device will not be pinned.')
}

/** The code the running `enroll` made, for a cancel. */
export type Made = { codeId?: string }

/**
 * The program was ended (SIGTERM: the Mac app's Cancel, or a code it replaced): the code must not stay on disk or work later.
 * Ctrl-C keeps it (`enroll --confirm` answers later). A closed terminal keeps it too, except the Mac app's (`--no-qr` without
 * `--json`): nobody can come back to a code its window showed.
 */
function cancelOnSignal(values: EnrollFlags, io: EnrollIO, files: EnrollFiles, made: Made): () => void {
  const signals: EndSignal[] = values['no-qr'] && !values.json ? ['SIGTERM', 'SIGHUP'] : ['SIGTERM']
  return (io.onSignal ?? onProcessSignal)(signals, () => {
    if (made.codeId) files.cancel(made.codeId)
  })
}

/**
 * Keeps the code in its file, then sends its hash to the relay: only the hash leaves this machine. A relay that does not
 * take it gets the file removed again. Returns the code's id.
 */
export async function registerCode(
  http: Pick<RelayHttp, 'enroll'>,
  files: EnrollFiles,
  code: string,
  pending: PendingCode,
  made: Made,
): Promise<string> {
  const hash = enrollAuthHash(deriveEnrollAuth(code))
  const codeId = enrollCodeId(hash)
  const { expires_at, label } = pending
  made.codeId = codeId // before the write, so a cancel from here on finds the file
  files.writePending(codeId, pending)
  try {
    await http.enroll({ code_id: codeId, code_auth_hash: hash, expires_at, ...(label ? { label } : {}) })
  } catch (e) {
    files.removeAll(codeId) // the file above holds a code the relay never heard of: take it back
    throw e
  }
  return codeId
}

/** A new one-use code: kept here, its hash sent to the relay. Returns the link and when it stops working. */
async function newCode(
  relay: { http: Pick<RelayHttp, 'enroll' | 'descriptor'>; url: string },
  cli: EnrollCli,
  files: EnrollFiles,
  label: string | undefined,
  now: number,
  made: Made,
) {
  const { http, url: relayUrl } = relay
  const code = newEnrollCode()
  const expiresAt = new Date(now + CODE_MS).toISOString()
  // Before anything is written, so a failure here cannot leave a pending code. Only a relay that answers its descriptor gets
  // `fp=`: an older relay's web takes the whole fragment as the code, so a link with `fp` would fail there, while a relay
  // that has a descriptor serves a web built at the same sha, which reads `fp`.
  // 404 is an old relay (plain link, nothing said); a descriptor that cannot be read is NOT that, so the caller says so.
  const d = (cli.linkFp ?? ENROLL_LINK_FP) ? await http.descriptor() : ({ kind: 'off' } as const)
  const fp = d.kind === 'found' ? bridgeKeyFingerprintFromB64(await cli.bridgeKeyB64()) : undefined
  const noFp = d.kind === 'unavailable'
  const oldRelay = d.kind === 'absent'
  const pending = {
    code,
    ...(label ? { label } : {}),
    created_at: new Date(now).toISOString(),
    expires_at: expiresAt,
  }
  // the code itself stays on this machine and in the link fragment
  let codeId: string
  try {
    codeId = await registerCode(http, files, code, pending, made)
  } catch (e) {
    if (e instanceof RelayHttpError && e.status === 401)
      throw Object.assign(cli.fail(await cli.keyRefusedHint(e)), { keyRefused: true })
    throw e
  }
  return {
    codeId,
    link: formatEnrollLink(relayUrl, code),
    fpLink: formatEnrollLink(relayUrl, code, fp),
    // the phone's QR in a terminal keeps the Mac's name; the Mac app gets it on a line of its own (see the `noQr` branch below)
    nameLink: formatEnrollLink(relayUrl, code, fp, cli.macName?.()),
    macName: fp ? encodedMacName(cli.macName?.() ?? '') : '',
    fp,
    noFp,
    oldRelay,
    expiresAt,
  }
}

type EnrollFlags = { label?: string; confirm?: boolean; 'no-qr'?: boolean; json?: boolean }

export async function cmdEnroll(env: BridgeEnv, args: string[], io: EnrollIO, cli: EnrollCli): Promise<number> {
  let values: EnrollFlags
  try {
    values = parseArgs({
      args,
      options: {
        label: { type: 'string' },
        confirm: { type: 'boolean' },
        'no-qr': { type: 'boolean' },
        json: { type: 'boolean' },
      },
      strict: true,
    }).values
  } catch (e) {
    if (args.some((a) => a === '--json' || a.startsWith('--json=')))
      return jsonEnd(io, { event: 'error', code: 'usage', text: (e as Error).message })
    throw e
  }
  const files = new EnrollFiles(paths(env.home).enrollPending)
  const made: Made = {}
  const release = cancelOnSignal(values, io, files, made)
  try {
    return await runEnroll(env, values, io, cli, files, made)
  } finally {
    release()
  }
}

async function runEnroll(
  env: BridgeEnv,
  values: EnrollFlags,
  io: EnrollIO,
  cli: EnrollCli,
  files: EnrollFiles,
  made: Made,
): Promise<number> {
  if (values.json) {
    if (values.confirm) return jsonEnd(io, { event: 'error', code: 'usage', text: '--json does not go with --confirm' })
    try {
      return await enrollJson(env, values.label, io, cli, files, made)
    } catch (e) {
      // whatever went wrong, the program hears it as an event, and an open question is answered no
      try {
        for (const id of files.awaitingAnswer()) {
          const c = files.readConfirm(id)
          if (c && enrollingNow.has(id)) files.writeAnswer(id, { yes: false, device_id: c.device_id })
        }
      } catch {
        // no answer file is a no too: the bridge pins only on a written yes
      }
      return jsonEnd(io, { event: 'error', code: 'internal', text: (e as Error).message })
    } finally {
      enrollingNow.clear()
    }
  }
  if (values.confirm) {
    const ids = files.awaitingAnswer()
    if (!ids.length) io.out('nothing is waiting for confirmation')
    for (const id of ids) await promptPending(files, id, io)
    return 0
  }
  const relay = { http: await cli.http(), url: cli.relayUrl() }
  // D56: the phone's four words only reach a live bridge. Say so BEFORE the one-use code is made and shown.
  const bridge = cli.bridge()
  if (bridge.level !== 'ok') {
    io.out(`Warning: ${bridge.text}`)
    io.out(
      'Nobody can pin the new device until a live bridge is running, and this link works only once. Start the agent first if you can; continuing.',
    )
  }
  ensureDir(files.dir)
  return showCode(values['no-qr'] === true, values.label, relay, files, io, cli, made)
}

/** Makes the code, shows it, and waits for a device to use it; then the owner's y/N. */
async function showCode(
  noQr: boolean,
  label: string | undefined,
  relay: Parameters<typeof newCode>[0],
  files: EnrollFiles,
  io: EnrollIO,
  cli: EnrollCli,
  made: Made,
): Promise<number> {
  const now = io.now()
  const { codeId, link, fpLink, nameLink, macName, fp, noFp, oldRelay, expiresAt } = await newCode(
    relay,
    cli,
    files,
    label,
    now,
    made,
  )
  io.out('Open this link on the device you want to add (it works once, for 10 minutes):')
  // `--no-qr` is the Mac app, which takes a line that STARTS with the relay origin as the code: the first line stays the plain
  // link. The fingerprint link goes on a second line that starts with words, and the time the link stops working on a third:
  // the Mac app reads both by those exact words (EnrollOutput.swift) for a phone's QR and its countdown.
  io.out(noQr ? link : fpLink)
  if (noQr && fp) io.out(`For the Talos phone app: ${fpLink}`)
  // The name has a line of its own, and the line above stays exactly as older Mac apps read it (they need 43 characters after `&fp=`).
  // A Mac app that does not know this line skips it (it has no `/enroll#`).
  if (noQr && fp && macName) io.out(`${NAME_LABEL}${macName}`)
  if (noQr) io.out(`This link works until: ${expiresAt}`)
  if (noFp) io.out(NO_FP_TEXT)
  if (!noQr) {
    io.out('Or point the phone camera at this code:')
    const lines = await cli.renderQr(nameLink)
    if (lines) for (const l of lines) io.out(l)
    else io.out('(The code could not be drawn here; use the link above.)')
  }
  if (oldRelay) io.out(OLD_RELAY_TEXT) // after the QR, so it never sits between the link and its code
  io.out('Waiting for the device… (Ctrl-C to stop; `talos-app enroll --confirm` answers later)')
  while (io.now() - now < CODE_MS) {
    if (files.readConfirm(codeId)) {
      await promptPending(files, codeId, io, noQr)
      return 0
    }
    if (!files.readPending(codeId)) {
      io.out(files.readAgain(codeId) ? SIGNED_IN_AGAIN_TEXT : 'This code was used or removed.')
      return 0
    }
    await io.sleep(500)
  }
  // a device that used the code in the last moment, while this slept, is still asked about
  if (files.readConfirm(codeId)) {
    await promptPending(files, codeId, io, noQr)
    return 0
  }
  if (noQr) files.cancel(codeId) // the Mac app makes a new code; this one is dead
  io.out('Timed out. Run `talos-app enroll` again for a new link.')
  return 0
}

type JsonEvent =
  | { event: 'warning'; code: 'bridge_not_live' | 'no_fp' | 'old_relay'; text: string }
  | { event: 'link'; link: string; expires_at: string; fp?: string }
  | { event: 'confirm'; device_name: string; words: string[] }
  | { event: 'answered'; yes: boolean }
  | { event: 'pinned'; device_id: string; again?: true }
  | { event: 'not_pinned'; code: 'timeout' }
  | { event: 'used' }
  | { event: 'expired' }
  | { event: 'error'; code: 'usage' | 'key_refused' | 'relay' | 'bad_words' | 'internal'; text: string }

function emit(io: EnrollIO, e: JsonEvent) {
  ;(io.emit ?? writeStdout)(JSON.stringify(e))
}
/** The last event, and the exit code that goes with it (0: pinned, or answered no). */
function jsonEnd(io: EnrollIO, e: JsonEvent): number {
  emit(io, e)
  return e.event === 'pinned' || (e.event === 'answered' && !e.yes) ? 0 : 1
}

/** The code is gone with no answer of ours: a device this Mac already pinned signed in again, or it was used or removed. */
function codeGone(io: EnrollIO, files: EnrollFiles, codeId: string): number {
  const again = files.readAgain(codeId)
  return jsonEnd(io, again ? { event: 'pinned', device_id: again.device_id, again: true } : { event: 'used' })
}

/** The code this `enroll --json` made, so a failure answers no only for its own open question. */
const enrollingNow = new Set<string>()

async function enrollJson(
  env: BridgeEnv,
  label: string | undefined,
  io: EnrollIO,
  cli: EnrollCli,
  files: EnrollFiles,
  mine: Made,
) {
  const p = paths(env.home)
  let made: Awaited<ReturnType<typeof newCode>>
  try {
    const relay = { http: await cli.http(), url: cli.relayUrl() }
    const bridge = cli.bridge()
    if (bridge.level !== 'ok') emit(io, { event: 'warning', code: 'bridge_not_live', text: bridge.text })
    ensureDir(p.enrollPending)
    made = await newCode(relay, cli, files, label, io.now(), mine)
  } catch (e) {
    const refused = (e as { keyRefused?: boolean }).keyRefused === true
    return jsonEnd(io, { event: 'error', code: refused ? 'key_refused' : 'relay', text: (e as Error).message })
  }
  enrollingNow.add(made.codeId)
  const now = io.now()
  // `link` stays the plain link for older readers (the Windows pair script takes nothing after the code); `fp` is separate
  if (made.noFp) emit(io, { event: 'warning', code: 'no_fp', text: NO_FP_TEXT })
  if (made.oldRelay) emit(io, { event: 'warning', code: 'old_relay', text: OLD_RELAY_TEXT })
  emit(io, { event: 'link', link: made.link, expires_at: made.expiresAt, ...(made.fp ? { fp: made.fp } : {}) })
  while (io.now() - now < CODE_MS) {
    const c = files.readConfirm(made.codeId)
    if (c) {
      const words = wordsOf(c)
      if (!plainWords(words)) {
        files.writeAnswer(made.codeId, { yes: false, device_id: c.device_id })
        return jsonEnd(io, { event: 'error', code: 'bad_words', text: 'the device record holds no four plain words' })
      }
      emit(io, { event: 'confirm', device_name: cleanDeviceName(c.name), words })
      const before = io.now() // a pin from this answer is stamped after this, whatever the answer and emit take
      const ok = await answerFor(files, made.codeId, c.device_id, '', io, jsonYes)
      if (ok === null) return codeGone(io, files, made.codeId)
      if (!ok) return jsonEnd(io, { event: 'answered', yes: false })
      emit(io, { event: 'answered', yes: true })
      const store = new DeviceStore(p.devicesJson)
      const asked = io.now()
      while (io.now() - asked < PIN_WAIT_MS) {
        const d = store.get(c.device_id)
        // pinned by this answer: a device pinned before it would say nothing about this run
        if (d?.pinned_at && !d.revoked_at && Date.parse(d.pinned_at) >= before - 1000)
          return jsonEnd(io, { event: 'pinned', device_id: c.device_id })
        await io.sleep(500)
      }
      return jsonEnd(io, { event: 'not_pinned', code: 'timeout' })
    }
    if (!files.readPending(made.codeId)) return codeGone(io, files, made.codeId)
    await io.sleep(500)
  }
  return jsonEnd(io, { event: 'expired' })
}
