// Restart agent from the phone while the agent's own bridge is down (packages/protocol/src/helper-restart.ts). The bridge is a child
// of the agent, so this supervisor asks the relay for the owner's tap itself, and only while the bridge cannot take it.
//
// The relay is not trusted about who asked: the tap must be an `agent.recover` restart, signed by a device this Mac pinned and has not
// revoked, signed just now and after the agent's last restart. It then goes the bridge's own way (agent-request.json with the owner's
// proof), so whoever runs the agent (restart-wiring.ts here, the Mac app for a CLI agent) checks the proof again and keeps its own
// rules: the owner's Stop, two minutes between restarts, each proof used once. Nothing here starts or stops the agent, and one tap
// writes at most one request.
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  AGENT_REQUEST_FILE,
  AgentRecoverFrame,
  buildAgentRequestProof,
  type HelperRestartOutcomeT,
  type HelperRestartReqT,
  HelperRestartRes,
  type JwkP256T,
  MAIN_RESTART_CHECK_FILE,
  MAIN_RESTART_CHECK_MAX_BYTES,
  MainRestartCheckFile,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { writeAgentRequest } from '../agent-recover.ts'
import { restartedSince } from '../restart-since.ts'
import { readSmallFile } from '../small-file.ts'
import { REQUEST_MAX_BYTES } from './main-request.ts'
import { RESTART_PROOF_MAX_AGE_MS, RESTART_PROOF_MAX_FUTURE_MS } from './restart-proof.ts'

/** How long a written request may lie untaken (whoever runs the agent looks about once a second). */
export const TAKE_WAIT_MS = 7_000
/** After it was taken, how long a refusal may take to show in main-restart-check.json. */
export const REFUSAL_WAIT_MS = 1_500
const LOOK_MS = 200
const HANDLED_KEPT = 64

export type PhoneRestartDeps = {
  home: string
  /** Wall clock, unix ms. */
  now: () => number
  sleep: (ms: number) => Promise<void>
  audit: (e: string, f?: Record<string, string>) => void
  pinnedKey: (deviceId: string) => JwkP256T | undefined
  /** This supervisor still runs and holds the lock. */
  active: () => boolean
  /** The owner stopped the agent (the Mac app's pane, which nothing here can start): an untaken request then says so, not "try again". */
  ownerStopped?: () => boolean
  /** One signed `POST /bridge/restart`: its answer, or null when the relay refused or does not know the route. */
  call: (body: HelperRestartReqT) => Promise<unknown>
}

function requestId(home: string): string | null {
  const f = readSmallFile(join(home, AGENT_REQUEST_FILE), REQUEST_MAX_BYTES)
  if (f.kind !== 'data') return null
  try {
    const id = (JSON.parse(f.text) as { control_id?: unknown } | null)?.control_id
    return typeof id === 'string' ? id : null
  } catch {
    return null
  }
}

/** Whoever runs the agent refused this request: why, in the phone's terms. Null while it says nothing of the kind. */
function refusal(home: string, controlId: string): HelperRestartOutcomeT | null {
  const f = readSmallFile(join(home, MAIN_RESTART_CHECK_FILE), MAIN_RESTART_CHECK_MAX_BYTES)
  if (f.kind !== 'data') return null
  try {
    const last = MainRestartCheckFile.parse(JSON.parse(f.text)).last
    if (last?.control_id !== controlId || last.outcome !== 'refused') return null
    return last.detail === 'owner_stopped' || last.detail === 'too_soon' ? last.detail : 'refused'
  } catch {
    return null
  }
}

/** Follows the written request until it was taken and not refused. One nobody took is withdrawn: it must not fire later. */
async function outcomeOf(d: PhoneRestartDeps, controlId: string): Promise<HelperRestartOutcomeT> {
  for (let waited = 0; waited < TAKE_WAIT_MS; waited += LOOK_MS) {
    if (requestId(d.home) !== controlId) {
      for (let after = 0; ; after += LOOK_MS) {
        const no = refusal(d.home, controlId)
        if (no) return no
        if (after >= REFUSAL_WAIT_MS) return 'restarting'
        await d.sleep(LOOK_MS)
      }
    }
    await d.sleep(LOOK_MS)
  }
  if (requestId(d.home) !== controlId) return refusal(d.home, controlId) ?? 'restarting'
  try {
    unlinkSync(join(d.home, AGENT_REQUEST_FILE))
  } catch {
    // taken this instant: it runs
    return 'restarting'
  }
  return d.ownerStopped?.() ? 'owner_stopped' : 'not_taken'
}

export class PhoneRestart {
  /** Taps already answered: the relay handing one over again changes nothing. */
  private readonly handled: string[] = []
  constructor(private readonly d: PhoneRestartDeps) {}

  /** Asks once, and acts on what is there. Throws only when the relay cannot be reached. */
  async poll(): Promise<void> {
    const { d } = this
    const res = HelperRestartRes.safeParse(await d.call({}))
    const raw = res.success ? res.data.tap : null
    if (!raw) return
    const f = AgentRecoverFrame.safeParse(raw)
    // not a restart tap at all: there is nothing to answer, and the relay lets it run out
    if (!f.success || f.data.action !== 'restart') return d.audit('phone_restart_refused', { why: 'not a restart tap' })
    const id = f.data.control_id
    if (this.handled.includes(id)) return d.audit('phone_restart_refused', { why: 'handed over twice' })
    this.handled.push(id)
    if (this.handled.length > HANDLED_KEPT) this.handled.shift()
    const outcome = await this.act(raw, f.data)
    d.audit('phone_restart', { outcome })
    await d.call({ control_id: id, outcome })
  }

  private async act(
    raw: Record<string, unknown>,
    f: { control_id: string; device_id: string; ts: string },
  ): Promise<HelperRestartOutcomeT> {
    const { d } = this
    const key = d.pinnedKey(f.device_id)
    if (!key) return 'not_paired'
    const proof = buildAgentRequestProof(raw)
    if (!proof || !(await verifyOwnerFrame(raw, key))) return 'bad_signature'
    const age = d.now() - Date.parse(f.ts)
    if (!(age <= RESTART_PROOF_MAX_AGE_MS && age >= -RESTART_PROOF_MAX_FUTURE_MS)) return 'clock_off'
    if (restartedSince(d.home, f.ts, d.now())) return 'superseded'
    if (!d.active()) return 'not_taken'
    try {
      writeAgentRequest(d.home, f.control_id, d.now(), { proof })
    } catch {
      return 'not_saved'
    }
    return outcomeOf(d, f.control_id)
  }
}
