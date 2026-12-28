// Device pinning on the Mac (spec 3.5, 4.10). The relay never sees `code_bind`, so it cannot mint a binding for its own
// key. A binding that verifies still is not enough: the owner answers y/N at the Mac, with a four-word fingerprint, and
// only `y` pins the device. The one device nobody is asked about is one this Mac pinned already, with the same key, that
// signed this very enrollment with that key: it gains nothing here, and silence at the Mac must not take its place away.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  type Frame,
  fingerprintWords,
  jcs,
  SETTINGS_PLACES,
  sanitizeExternal,
  verifyDeviceProof,
  verifyEnrollment,
} from '@talos-app/protocol'
import { agentNeverSetUp } from './agent-setup-state.ts'
import { macClock } from './clock-meta.ts'
import { type BridgeContext, postSystemNotice } from './context.ts'
import { DeviceStore } from './devices.ts'
import {
  type AnswerFile,
  CONFIRM_WAIT_MS,
  type ConfirmFile,
  EnrollFiles,
  ownWindowMark,
  PENDING_KEEP_MS,
} from './enroll-files.ts'
import { devicePinnedFrame } from './frames-out.ts'
import { appSupportDir } from './guards/rules.ts'
import { agentDirFromEnv } from './last-good.ts'
import { pollOnboardingHello, sayHello } from './onboarding-hello.ts'
import { movedWindow } from './own-server-files.ts'
import { tellServerRenewed, windowIsBack } from './own-server-repair.ts'
import type { Tripwire } from './tripwire.ts'

type Enrolled = Extract<Frame, { type: 'device.enrolled' }>
type Revoked = Extract<Frame, { type: 'device.revoked' }>

const DEVICE_NAME_MAX = 40

const UNSAFE_NAME_CHARS = new RegExp(
  `[${['\\u0000-\\u001f', '\\u007f-\\u009f', '\\u061c', '\\u200b-\\u200f', '\\u2028-\\u202e', '\\u2066-\\u2069', '\\ufeff', '\\u{e0000}-\\u{e007f}'].join('')}]+`,
  'gu',
)

/** How the owner's line for a new device starts; the name after it, in quotes, is the device's own words. `read_thread` says so to the agent for a line kept without the agent's own wording (from before it was kept). */
export const NEW_DEVICE_LINE = 'New device connected: '

/**
 * The device name is chosen by the phone (and rewritable by a compromised relay: the binding does not cover it). It is
 * never trusted: control, escape and bidi characters go, it becomes one line, the quote characters go, and it is capped.
 */
export function cleanDeviceName(name: string): string {
  const oneLine = name.replace(UNSAFE_NAME_CHARS, ' ').replace(/["`\\]/g, "'")
  const s = sanitizeExternal(oneLine, DEVICE_NAME_MAX).replace(/\s+/g, ' ').trim()
  return s === '' ? 'unnamed device' : s
}

const REMOVE_IT = `If this wasn't you, remove it in Settings under ${SETTINGS_PLACES.devices[0]}.`

/**
 * What only the agent reads: the four words, and the name marked as text the device chose, so a name that reads like an order
 * is not taken for one. The person's line says the same event in plain words. In a note's meta a quote becomes `_`, so the name has none.
 */
const forAgent = (what: string, id: string, name: string, at: string): string =>
  `${what} (${fingerprintWords(id).join(' ')}), device-supplied name (untrusted text): "${name.replaceAll('_', '-')}", ${at.slice(0, 16).replace('T', ' ')} UTC.`

// The Mac app's own setup markers (FirstHello.swift): `setup-in-progress` from when the folder is made until the end;
// `setup-dismissed` while the owner has closed that window before the end (opening it again removes it).
const setupMarker = (name: string): boolean => existsSync(join(appSupportDir(process.env.HOME || homedir()), name))
const macSetupOpen = (): boolean => setupMarker('setup-in-progress')

export class Enrollment {
  readonly files: EnrollFiles
  /** Called once a device is pinned, whether or not telling the relay worked (inbound-waiting.ts: its messages may be waiting). */
  onPinned: () => void = () => {}
  /** Devices whose revocation could not be saved and that the owner was told about, so a replay does not tell him again. */
  private readonly unsavedTold = new Set<string>()

  constructor(
    private readonly ctx: BridgeContext,
    /** The agent folder (TALOS_AGENT_DIR); a test passes its own. */
    private readonly agentDir: () => string | undefined = () => agentDirFromEnv(process.env),
    /** Told of a new device once its line is stored, so the owner reads of it once. */
    private readonly tripwire?: Pick<Tripwire, 'deviceAnnounced'>,
  ) {
    this.files = new EnrollFiles(ctx.paths.enrollPending)
  }

  private async pinned(
    deviceId: string,
    ok: boolean,
    reason?: 'declined' | 'bad_binding' | 'code_unknown' | 'revoked',
    again?: boolean,
  ) {
    try {
      await this.ctx.transport.sendDurable(devicePinnedFrame(this.ctx.clock.now(), deviceId, ok, reason, again))
    } catch (e) {
      this.ctx.log.warn('device.pinned not sent', { error: (e as Error).message })
    }
  }

  /**
   * True when the frame carries a signature over this code and device by the device's own key. The Mac checks it itself: the id
   * and the public key are not secret, the relay's word is not enough, and a relay that lost its device list does not ask for a
   * proof at all. It counts for nothing unless `isPinnedKey` holds too; anything missing or wrong is a no, and the owner is asked.
   */
  private async provesItsKey(frame: Enrolled): Promise<boolean> {
    const { id, pubkey_jwk: jwk } = frame.device
    return Boolean(
      frame.proof && (await verifyDeviceProof(jwk, { ...frame.proof, codeId: frame.code_id, deviceId: id })),
    )
  }

  /** True when this very key is the one this Mac pinned for that device id. No await: ask it right before acting on it. */
  private isPinnedKey({ id, pubkey_jwk: jwk }: Enrolled['device']): boolean {
    const key = this.ctx.devices.pinnedKey(id)
    return key !== undefined && key.x === jwk.x && key.y === jwk.y
  }

  /** The owner's answer to this code's question. One that names another device is no answer about this one. */
  private answerAbout(codeId: string, deviceId: string) {
    const a = this.files.readAnswer(codeId)
    return a && (a.device_id === undefined || a.device_id === deviceId) ? a : undefined
  }

  /** Every code with a question about this device, answered or not. */
  private questionsAbout(deviceId: string): string[] {
    return this.files.codeIds().filter((c) => this.files.readConfirm(c)?.device_id === deviceId)
  }

  /** Leaves word for a CLI still waiting on this code that the device is paired. Written before the code's files go. */
  private noteAgain(codeId: string, deviceId: string): void {
    try {
      this.files.writeAgain(codeId, { device_id: deviceId, at: new Date(this.ctx.clock.now()).toISOString() })
    } catch (e) {
      this.ctx.log.warn('signed-in-again note not written', { error: (e as Error).message })
    }
  }

  /** A device this Mac already trusts used a new code: the pin stands, the code is spent, and nobody is asked. */
  private async signedInAgain(frame: Enrolled, openCodes: string[]): Promise<void> {
    const { ctx } = this
    const id = frame.device.id
    const at = new Date(ctx.clock.now()).toISOString()
    const spent = new Set([frame.code_id, ...openCodes])
    for (const c of spent) this.noteAgain(c, id)
    const other = this.files.readConfirm(frame.code_id)
    // queued first, removed next, acked last: a crash in between replays the enrollment and answers it the same way
    const sent = this.pinned(id, true, undefined, true)
    // an open question about this same device (from another code) goes too: left unanswered, its "declined" would unpin it
    for (const c of spent) this.files.removeAll(c)
    await sent
    windowIsBack(ctx, at)
    if (other && other.device_id !== id) {
      ctx.log.security('second enrollment on a pending code: the first device refused', { device_id: other.device_id })
      await this.pinned(other.device_id, false, 'code_unknown')
    }
    ctx.log.info('pinned device signed in again', { device_id: id })
    try {
      const name = cleanDeviceName(ctx.devices.get(id)?.name ?? '')
      await postSystemNotice(
        ctx,
        `"${name}" signed in again with a new setup code, ${macClock(Date.parse(at))}. ${REMOVE_IT}`,
        {
          toAgent: true,
          agentText: `${forAgent('A paired device signed in again with a new setup code', id, name, at)} If that was not you, remove it in Settings, ${SETTINGS_PLACES.devices[0]}.`,
        },
      )
    } catch (e) {
      ctx.log.warn('signed-in-again notice not posted', { error: (e as Error).message })
    }
  }

  /**
   * `device.enrolled` from the relay: check the binding against the pending code, then wait for the owner's y/N, unless it is
   * a device this Mac already pinned that proves its key.
   */
  async onEnrolled(frame: Enrolled): Promise<void> {
    const { ctx } = this
    const dev = frame.device
    if (ctx.devices.isRevoked(dev.id)) {
      ctx.log.security('enrollment for a revoked device refused', { device_id: dev.id })
      return this.pinned(dev.id, false, 'revoked')
    }
    const proven = await this.provesItsKey(frame)
    const pending = this.files.readPending(frame.code_id)
    if (!pending) {
      // An enrollment answered already and delivered again, or one the Mac slept through until the code was cleared away. A no
      // would unpin a phone that has just proved it is the paired one; a yes needs the code. So neither is sent.
      if (proven && this.isPinnedKey(dev))
        return ctx.log.warn('a paired device used a code that is no longer here', { device_id: dev.id })
      return this.pinned(dev.id, false, 'code_unknown')
    }
    const code = pending.own_window_code ?? pending.code ?? ''
    const ok = await verifyEnrollment(code, dev.id, dev.pubkey_jwk, frame.binding)
    if (!ok) {
      ctx.log.security('enrollment binding did not verify', { device_id: dev.id })
      return this.pinned(dev.id, false, 'bad_binding')
    }
    // cancelled while the binding was checked: a question for a code that is gone would never be asked, answered or removed. A no
    // would unpin a phone that has just proved it is the paired one (as above), so such a phone is sent nothing.
    if (!this.files.readPending(frame.code_id)) {
      if (proven && this.isPinnedKey(dev))
        return ctx.log.warn('a paired device used a code that is no longer here', { device_id: dev.id })
      return this.pinned(dev.id, false, 'code_unknown')
    }
    // Asked only now, after the last await: a revoke, or a yes to an older code, may have landed meanwhile. An answer already
    // given is acted on by poll(), never dropped, so with one waiting the device goes the ordinary way.
    if (proven && this.isPinnedKey(dev)) {
      const open = this.questionsAbout(dev.id)
      if (!open.some((c) => this.answerAbout(c, dev.id))) return this.signedInAgain(frame, open)
    }
    const existing = this.files.readConfirm(frame.code_id)
    if (existing) {
      if (existing.device_id === dev.id) return // the relay delivered the same enrollment twice
      // F2: a second device on a code that is already awaiting the owner. Neither is pinned: the prompt the owner
      // may be answering belongs to the first device, so it is withdrawn, and the code is spent.
      ctx.log.security('second enrollment on a pending code: both refused', {
        device_id: dev.id,
        first_device_id: existing.device_id,
      })
      this.files.removeAll(frame.code_id)
      await this.pinned(existing.device_id, false, 'code_unknown')
      return this.pinned(dev.id, false, 'code_unknown')
    }
    this.files.writeConfirm(frame.code_id, {
      device_id: dev.id,
      name: cleanDeviceName(dev.name),
      fingerprint: [...fingerprintWords(dev.id)],
      pubkey_jwk: dev.pubkey_jwk,
      created_at: new Date(ctx.clock.now()).toISOString(),
    })
    ctx.log.info('device awaiting the Mac confirmation', { device_id: dev.id })
  }

  /** `device.revoked` from the app: mark devices.json the same way the CLI does. */
  async onRevoked(frame: Revoked): Promise<void> {
    const { ctx } = this
    try {
      ctx.devices.revoke(frame.device_id, new Date(ctx.clock.now()).toISOString())
    } catch (e) {
      // Still not on disk: the frame stays unacked and the relay replays it. The owner hears of it once per device.
      ctx.devices.markRevokeUnsaved(frame.device_id)
      ctx.term?.endDevice(frame.device_id) // no disk write needed to end a view
      ctx.browser?.endDevice(frame.device_id)
      if (!this.unsavedTold.has(frame.device_id)) {
        try {
          const named = this.ownersName(frame.device_id)
          await postSystemNotice(
            ctx,
            `Removing ${named.person} could not be saved on this computer. Until it is, Talos refuses that device here and has closed its views. It tries again when the connection comes back or Talos restarts. Check that this computer has free disk space.`,
            {
              toAgent: true,
              agentText: `Revoking device ${frame.device_id}${named.agent} could not be saved on this computer. Until it is, Talos refuses that device here and has closed its views. It tries again when the relay reconnects or Talos restarts. Check that the disk has room and that devices.json is readable.`,
            },
          )
          this.unsavedTold.add(frame.device_id) // told only once it was posted: the same disk can refuse the notice
        } catch (err) {
          ctx.log.warn('revoke-unsaved notice not posted', { error: (err as Error).message })
        }
      }
      throw e
    }
    ctx.term?.endDevice(frame.device_id)
    ctx.browser?.endDevice(frame.device_id)
    const named = this.ownersName(frame.device_id)
    await postSystemNotice(this.ctx, `Removed ${named.person}.`, {
      toAgent: true,
      agentText: `Device revoked: ${frame.device_id}${named.agent}.`,
    })
  }

  /** A device for a notice: its name in quotes for the person when one is on file, and the same name marked untrusted for the agent. */
  private ownersName(id: string): { person: string; agent: string } {
    const raw = this.ctx.devices.get(id)?.name
    // a device this Mac never knew is kept under its id
    if (!raw || raw === id) return { person: 'a device', agent: '' }
    const name = cleanDeviceName(raw)
    return {
      person: `"${name}"`,
      agent: `, device-supplied name (untrusted text): "${name.replaceAll('_', '-')}"`,
    }
  }

  /**
   * An own-window enrolment was answered without anyone comparing words, so it may only be the first device: the list is
   * readable and empty, or holds this same id and key alone (the replay of a pin after a crash). And the key in the
   * question must still be the one the yes was given for. Returns why it may not pin, or undefined when it may.
   */
  private ownWindowRefusal({ device_id: id, pubkey_jwk: jwk }: ConfirmFile, { pubkey_jwk: said }: AnswerFile) {
    if (!said || !jwk || jcs(said) !== jcs(jwk)) return 'key'
    const devices = new DeviceStore(this.ctx.paths.devicesJson) // read now, never from a cache
    if (devices.isCorrupt()) return 'corrupt'
    if (this.ctx.devices.anyRevokeUnsaved()) return 'revoke_unsaved'
    const only = devices
      .list()
      .every((d) => d.id === id && !d.revoked_at && d.pubkey_jwk?.x === jwk.x && d.pubkey_jwk?.y === jwk.y)
    return only ? undefined : 'other_device'
  }

  /** Never a new pin. A key that is pinned here already keeps its place, and is not told no. */
  private async refuseOwnWindow(codeId: string, { device_id: id, pubkey_jwk }: ConfirmFile, why: string) {
    this.ctx.log.security('own-window enrolment: not pinned', { why, device_id: id })
    this.files.removeAll(codeId)
    const pinned = this.isPinnedKey({ id, name: '', pubkey_jwk })
    await this.pinned(id, pinned, pinned ? undefined : 'declined')
  }

  /**
   * A question whose code went (its program was cancelled or ended) is refused, whatever answer lies beside it, and its device told
   * so. Run after the answers, so a yes about the same device has pinned it first: a pinned device is never told no from here.
   */
  private async refuseOrphans(): Promise<void> {
    for (const codeId of this.files.orphans()) {
      const device = this.files.readConfirm(codeId)?.device_id
      this.files.removeAll(codeId)
      if (device !== undefined) await this.refuseUnlessPinned(device)
    }
  }

  /** A question ended with no answer from the owner. Any no unpins at the relay, whatever its reason, so a pinned device is sent nothing. */
  private async refuseUnlessPinned(deviceId: string): Promise<void> {
    if (!this.ctx.devices.pinnedKey(deviceId)) await this.pinned(deviceId, false, 'code_unknown')
  }

  /** Acts on answers, times out unanswered prompts and removes stale pending codes. Called on file changes and every 10 s. */
  async poll(): Promise<void> {
    const { ctx } = this
    // the other request file the Mac app leaves for the bridge (a fixed hello, once): checked on the same file changes and 10 s poll
    await pollOnboardingHello(ctx, ctx.paths.onboardingDir, this.agentDir())
    const now = ctx.clock.now()
    this.files.sweepAgain(now)
    // Yes answers first: a yes closes the other questions about its device, so one that ran out while the Mac slept cannot send
    // a "declined" for a phone the owner has just accepted. A no the owner gave is never dropped, and comes last.
    const codes = this.files.codeIds()
    const saidYes = codes.filter((c) => {
      const asked = this.files.readConfirm(c)
      return asked && this.answerAbout(c, asked.device_id)?.yes
    })
    for (const codeId of new Set([...saidYes, ...codes])) {
      const pending = this.files.readPending(codeId)
      const confirm = this.files.readConfirm(codeId)
      if (!pending) continue
      if (!confirm) {
        if (now - Date.parse(pending.created_at) > PENDING_KEEP_MS) this.files.removeAll(codeId)
        continue
      }
      const answer = this.files.readAnswer(codeId)
      if (answer?.device_id !== undefined && answer.device_id !== confirm.device_id) {
        // an answer for some other device: it never pins this one
        ctx.log.security('answer does not match the pending device', { device_id: confirm.device_id })
        this.files.removeAll(codeId)
        await this.pinned(confirm.device_id, false, 'declined')
        continue
      }
      if (answer?.cancelled) {
        // closed or replaced, not answered: before the yes, so such a file never pins
        this.files.removeAll(codeId)
        await this.refuseUnlessPinned(confirm.device_id)
        ctx.log.info('pairing question cancelled', { device_id: confirm.device_id })
        continue
      }
      if (answer?.yes) {
        // checked here and pinned below with no await between them
        const why = pending.own_window_code === undefined ? undefined : this.ownWindowRefusal(confirm, answer)
        if (why) {
          await this.refuseOwnWindow(codeId, confirm, why)
          continue
        }
        const at = new Date(now).toISOString()
        // no device was ever pinned here (revoked ones still count)
        // the server inside the Mac app lost its data and hears of the same window again: that is no new device
        const same =
          pending.own_window_code !== undefined &&
          (this.isPinnedKey({ ...confirm, id: confirm.device_id }) ||
            // or the server took another port, and the window signed for the device it was before (own-window.ts)
            (answer.was !== undefined && answer.was === movedWindow(ctx.env.home)?.id))
        const firstEver = ctx.devices.list().length === 0 && !ctx.devices.isCorrupt()
        const r = ctx.devices.pin({ id: confirm.device_id, name: confirm.name, pubkey_jwk: confirm.pubkey_jwk }, at)
        // Before this code's own files go, so a crash in between replays the yes. Left open, another question about this device
        // would end in "declined" ten minutes later, and that unpins the phone at the relay.
        if (r.ok)
          for (const c of this.questionsAbout(confirm.device_id))
            if (c !== codeId && !this.answerAbout(c, confirm.device_id)) {
              this.noteAgain(c, confirm.device_id)
              this.files.removeAll(c)
            }
        this.files.removeAll(codeId)
        if (!r.ok) {
          if (r.reason === 'corrupt') ctx.log.security('devices.json is unreadable; device not pinned', {})
          await this.pinned(confirm.device_id, false, r.reason === 'corrupt' ? 'declined' : 'revoked')
          continue
        }
        // Before the notice below, and even when the relay could not be told: the device is pinned, so what waits for it must come
        try {
          await this.pinned(confirm.device_id, true)
        } finally {
          this.onPinned()
        }
        windowIsBack(ctx, at)
        const name = cleanDeviceName(confirm.name)
        try {
          // the window of this Mac's own app in first setup: no news to anybody. Any later time the person reads of it
          const inSetup = macSetupOpen() && ownWindowMark(ctx.paths.ownWindowUsed) === pending.created_at
          if (pending.own_window_code !== undefined) await tellServerRenewed(ctx)
          if (!same && (pending.own_window_code === undefined || !inSetup))
            await postSystemNotice(ctx, `${NEW_DEVICE_LINE}"${name}", ${macClock(now)}. ${REMOVE_IT}`, {
              // no turn of the agent for this (it would run on the owner's plan): it reads it with the owner's next message
              agentText: forAgent('New device pinned', confirm.device_id, name, at),
              throwIfUnsent: true,
            })
          this.tripwire?.deviceAnnounced(confirm.device_id, confirm.pubkey_jwk)
        } catch (e) {
          ctx.log.warn('new-device notice not posted', { error: (e as Error).message }) // the tripwire still says its line
        }
        ctx.log.info('device pinned', { device_id: confirm.device_id })
        // A Mac set up without the Mac app gets its greeting here; while that app's setup is open, the app asks for it at the end.
        const dir = this.agentDir()
        if (firstEver && agentNeverSetUp(dir) && !macSetupOpen()) await sayHello(ctx, 'connected', dir)
      } else if (answer || now - Date.parse(confirm.created_at) > CONFIRM_WAIT_MS) {
        this.files.removeAll(codeId)
        await this.pinned(confirm.device_id, false, 'declined')
        ctx.log.info('device not pinned', { device_id: confirm.device_id, answered: Boolean(answer) })
      }
    }
    await this.refuseOrphans()
    // a setup window closed before its end never asks for the greeting: say it once a device of the owner's is pinned
    if (macSetupOpen() && setupMarker('setup-dismissed') && ctx.devices.list().some((d) => !d.revoked_at))
      await sayHello(ctx, 'connected', this.agentDir())
  }
}
