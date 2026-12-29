import { expect, test } from 'bun:test'
import { join } from 'node:path'

test('the ps start time used by join is stable across caller time zones', () => {
  // Each zone runs in its own child: changing TZ in this process would change Bun's zone for the rest of the file.
  const src = join(import.meta.dir, '..', 'src', 'proc-identity.ts')
  const at = (tz: string) => {
    const r = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `import { processStartTime } from ${JSON.stringify(src)}; console.log(processStartTime(${process.pid}, { platform: 'darwin' }))`,
      ],
      { env: { ...process.env, TZ: tz }, stdout: 'pipe', stderr: 'pipe' },
    )
    expect(r.exitCode, r.stderr.toString()).toBe(0)
    return r.stdout.toString().trim()
  }
  const start = at('UTC0')
  expect(start).toMatch(/^utc:\d+$/)
  expect(at('Etc/GMT+5')).toBe(start)
})
