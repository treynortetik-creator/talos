// Settings changes just the existing nightly job and the flag read by dream/common.py.
import { closeSync, constants, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { OvernightNotesT, SchedulerAdapter } from '@talos-app/protocol'
import { desktopJsonPath, readDesktopSettings } from '../app-managed.ts'
import { sleepDisabled } from '../awake-question.ts'
import type { BridgeContext } from '../context.ts'
import { agentDirFromEnv } from '../last-good.ts'
import { ownerHost } from '../platform.ts'
import { realFileOrNull } from '../real-file.ts'
import { O_NOFOLLOW_ANY } from '../safe-open.ts'
import { exposedEtag } from '../schedules/chronos-adapter.ts'
import { gazetteerPath } from './reflex.ts'

const id = 'talos-dream-cycle'

async function switchJob(adapter: SchedulerAdapter, base_etag: string, enabled: boolean) {
  const plan = await adapter.validate({ op: 'update', id, base_etag, set: { enabled } })
  if (!plan.ok) return null
  const result = await adapter.apply(plan.normalized, plan.expectedEtag)
  return result.ok ? result.etag : null
}

export async function overnightNotes(
  ctx: BridgeContext,
  change?: { enabled: boolean; base_etag: string },
): Promise<OvernightNotesT | undefined> {
  const service = ctx.schedules
  const folder = agentDirFromEnv(process.env)
  if (!service || !folder || ownerHost() !== 'mac') return
  const root = realFileOrNull(folder)
  if (!root) return
  return service
    .enqueue(async () => {
      const d = await service.ensure()
      if (service.stopped || d.state !== 'ready') return
      const snap = await d.adapter.snapshot()
      const job = snap.schedules.find((j) => j.id === id)
      if (
        !service.managed(snap) ||
        !job ||
        job.kind !== 'claude' ||
        job.permissions !== 'restricted' ||
        job.runner !== 'headless' ||
        ![folder, root].some((p) =>
          job.allowed_tools.includes(`Bash(bash ${p}/scripts/talos-py.sh ${p}/scripts/dream/apply.py)`),
        )
      )
        return
      const dir = dirname(gazetteerPath(root))
      const flag = join(dir, 'dream-corrections.on')
      const st = lstatSync(flag, { throwIfNoEntry: false })
      if (st && !st.isFile()) return
      let etag = job.etag
      if (change) {
        if (
          change.base_etag !== etag ||
          job.changed_outside ||
          (change.enabled && (job.paused || snap.health.paused_all))
        )
          return
        const raw = await switchJob(d.adapter, etag, change.enabled)
        if (!raw) return
        const next = exposedEtag(raw, job.thread_id)
        try {
          if (change.enabled && !st) {
            mkdirSync(dir, { recursive: true, mode: 0o700 })
            closeSync(openSync(flag, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW_ANY, 0o600))
          } else if (!change.enabled && st) unlinkSync(flag)
        } catch {
          if (job.enabled !== change.enabled) await switchJob(d.adapter, next, job.enabled)
          return
        }
        etag = next
        await service.refresh().catch(() => undefined)
      }
      const job_enabled = change?.enabled ?? (job.enabled && !job.paused)
      const enabled = change?.enabled ?? (job_enabled && !!st)
      const brief = snap.schedules.find((j) => j.id === 'talos-morning-brief')
      const brief_enabled = !!brief?.enabled && !brief.paused && !brief.changed_outside && !snap.health.paused_all
      const awake = readDesktopSettings(desktopJsonPath(ctx.env.userHome))?.keepAwake === true || sleepDisabled()
      return { enabled, job_enabled, brief_enabled, awake, etag }
    })
    .catch(() => undefined)
}
