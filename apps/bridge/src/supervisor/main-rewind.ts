import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import {
  AgentConfig,
  checkControlFresh,
  leadThreadFor,
  MsgId,
  REWIND_WAKE_MS,
  ThreadSessionControlFrame,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { mainClaudeDir } from '../claude-dir.ts'
import { DeviceStore } from '../devices.ts'
import { readJsonFile, removeFile, writeJsonAtomic } from '../fsutil.ts'
import { Sidecar } from '../schedules/sidecar.ts'
import { forkAtOwnerMessage, RewindTooLong } from '../sdk-thread/resume-at.ts'
import { changed, rewindFile, rewindMark, rewindPreview, working } from '../session/sdk-main-rewind.ts'
import { readSmallFile } from '../small-file.ts'
import { applyDurableSync } from '../sqlite-sync.ts'
import { keepMainReset } from '../wake-me/limit-reset.ts'
import { buildMainEnv } from './launch-env.ts'
import type { MainDeps } from './main-deps.ts'
import { followMainMode } from './main-permission-state.ts'
import { launchConfigDir } from './main-sdk-config-dir.ts'
import { mainPermissionPath } from './main-sdk-control.ts'
import { ownerRequestPending } from './main-sdk-fs.ts'
import { isSessionId } from './session-id.ts'

const note = (home: string) => join(home, 'sdk-host-requests', '.main-rewound')
const noPoint = 'This message has no saved point to go back to.'

function openHistory(home: string) {
  const db = new Database(join(home, 'history.sqlite'), { readwrite: true })
  db.exec('PRAGMA busy_timeout = 5000')
  applyDurableSync(db)
  return db
}

function recordResult(db: Database, control_id: string, failure?: string) {
  const text = failure ?? 'Chat rewound. Send a message to continue from here.'
  const result = { control_id, ok: failure === undefined, text }
  db.query("UPDATE kv SET value=? WHERE key=? AND value='running'").run(JSON.stringify(result), `ctd:${control_id}`)
}

/** A reminder on the fork, without starting a turn or replaying the selected request. */
export function noteMainRewind(home: string, id: string, options: Options) {
  const saved = readJsonFile<{ session: string; control_id?: string; message_id?: string }>(note(home))
  if (saved?.session !== id) return
  const message_id = MsgId.safeParse(saved.message_id).data
  // The session can reach disk before the transaction commits. Only finish a still-pending request.
  if (saved.control_id) {
    let db: Database | undefined
    try {
      db = openHistory(home)
      recordResult(db, saved.control_id)
      writeJsonAtomic(note(home), { session: id, message_id }, 0o600, { durable: true })
    } catch {
      // Keep the request for the next start. The agent still needs the reminder.
    } finally {
      db?.close()
    }
  }
  const prompt = options.systemPrompt
  if (prompt && typeof prompt === 'object' && 'preset' in prompt) {
    // The fork ends with the inbox batch, including its original instruction to answer.
    const boundary = message_id
      ? `Everything through message_id ${message_id} is history. Do not answer or act on that batch again, even if it says "Answer it", unless a later message asks for it. Always answer later messages.`
      : ''
    const line =
      'The chat was rewound. Notes, files and completed actions remain. Check what was already done before acting again.'
    options.systemPrompt = {
      ...prompt,
      append: [prompt.append, line, boundary].filter(Boolean).join('\n'),
      snapshot: false,
    }
  }
}

type Seat = {
  baseHome: string
  session: string | null
  agentDir: string
  configDir: string
  env: Record<string, string>
  current: (epoch: string) => boolean
  idle: () => boolean
  reminder: () => boolean
  close: () => Promise<boolean>
}

/** Runs on the runtime's serial queue. Only the supervisor chooses the source and the fork. */
export async function takeMainRewind(home: string, d: MainDeps, seat: Seat) {
  const path = rewindFile(home)
  const data = readSmallFile(path, 32 * 1024)
  if (data.kind === 'absent') return
  removeFile(path)
  if (data.kind !== 'data') return
  const { frame, at } = JSON.parse(data.text)
  const parsed = ThreadSessionControlFrame.safeParse(frame)
  if (!parsed.success || !Number.isFinite(at)) return
  const f = parsed.data
  const tap = f.main_rewind
  if (!tap || f.action !== 'rewind' || !f.message_id) return
  const pinned = () => new DeviceStore(join(home, 'devices.json')).pinnedKey(f.device_id)
  const key = pinned()
  if (!key || !(await verifyOwnerFrame(frame, key))) return

  const db = openHistory(home)
  try {
    const update = db.query('UPDATE kv SET value=? WHERE key=? AND value=?')
    const id = `ctd:${f.control_id}`
    if (!update.run('running', id, rewindMark(tap.epoch, at)).changes) return
    const finish = (failure?: string) => recordResult(db, f.control_id, failure)
    const source = seat.session
    const blocked = () => {
      const now = d.wallMs()
      if (!seat.current(tap.epoch) || now < at || now - at >= REWIND_WAKE_MS || !checkControlFresh(f.ts, now).ok)
        return changed
      const cfg = d.config()
      if ('error' in cfg || cfg.runtime !== 'sdk' || cfg.session.id !== source || cfg.agentDir !== seat.agentDir)
        return changed
      const env = buildMainEnv(d.loginEnv(), cfg.env)
      launchConfigDir(d, cfg, env)
      const dir = env.CLAUDE_CONFIG_DIR || mainClaudeDir(env, env.HOME ?? seat.baseHome)
      if (
        resolve(cfg.agentDir, dir) !== seat.configDir ||
        resolve(cfg.agentDir, env.TALOS_APP_HOME ?? seat.baseHome) !== home ||
        !isDeepStrictEqual(key, pinned())
      )
        return changed
      const config = AgentConfig.parse(readJsonFile(join(home, 'config.json')))
      const { after, ...preview } = tap
      if (!isDeepStrictEqual(preview, rewindPreview(db, config, tap.epoch))) return changed
      if (
        !db
          .query("SELECT 1 FROM messages WHERE id=? AND author='owner' AND seq=? AND thread_id=?")
          .get(f.message_id!, after, f.thread_id)
      )
        return noPoint
      if (ownerRequestPending(home) || existsSync(mainPermissionPath(home)))
        return 'Answer the open request before rewinding.'
      if (
        db
          .query(
            "SELECT 1 FROM handoffs WHERE open=1 OR ((dir='to_main' OR from_main=1) AND delivered_at IS NULL) LIMIT 1",
          )
          .get() ||
        db.query('SELECT 1 FROM main_handover LIMIT 1').get()
      )
        return 'A task is still being handed off. Try again when it finishes.'
      if (
        db.query('SELECT 1 FROM main_inbound LIMIT 1').get() ||
        db
          .query<{ thread_id: string }, []>("SELECT thread_id FROM step_jobs WHERE state='open'")
          .all()
          .some((row) => !leadThreadFor(config, row.thread_id)) ||
        Object.values(new Sidecar(home, () => false).all.inflight).some((run) => !run.closed)
      )
        return working
    }
    const busy = () => {
      if (!seat.idle()) return working
      if (seat.reminder()) return 'Your agent has set itself a reminder. Go back after it, or press Stop first.'
    }
    let saving: string | undefined
    const savedFork = (fork: string) => {
      const saved = d.config()
      return !('error' in saved) && saved.session.id === fork
    }
    try {
      if (!isSessionId(source)) return finish(noPoint)
      const reason = blocked() ?? busy()
      if (reason) return finish(reason)
      const fork = await forkAtOwnerMessage(seat.agentDir, source, seat.configDir, f.thread_id, f.message_id)
      if (!isSessionId(fork) || !d.sessionSaved(seat.agentDir, fork, seat.env)) return finish(noPoint)
      if (blocked() || busy() || !(await seat.close())) return finish(changed)
      // An arrival during shutdown stays in the inbox. The next launch picks it up on the original conversation.
      db.transaction(() => {
        if (blocked() || !db.query("SELECT 1 FROM kv WHERE key=? AND value='running'").get(id)) return finish(changed)
        const saved = { session: fork, control_id: f.control_id, message_id: f.message_id }
        writeJsonAtomic(note(home), saved, 0o600, { durable: true })
        saving = fork
        d.saveSessionId(fork)
        if (!savedFork(fork)) return finish(changed)
        followMainMode(home, source, fork, d)
        keepMainReset(home, undefined)
        finish()
      }).immediate()
    } catch (e) {
      if (saving && savedFork(saving)) return finish()
      finish(
        e instanceof RewindTooLong
          ? e.message
          : 'The computer could not confirm the rewind. Check the chat before trying again.',
      )
    }
  } finally {
    db.close()
  }
}
