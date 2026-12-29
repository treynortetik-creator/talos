// First setup, and an update of a downloaded folder without pnpm. Keep bun.lock out of the checkout root, where it would change how updates install.
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'

const modules = 'node_modules'
const protocol = '@talos-app/protocol'
const target = '../../packages/protocol'
const existing = lstatSync(modules, { throwIfNoEntry: false })
if (existing && (!existing.isDirectory() || readlinkSync(`${modules}/${protocol}`) !== target)) process.exit(1)

const lock = readFileSync('scripts/bridge.lock', 'utf8')
// what a run that was ended left behind would look like a change of the person's own to an update
for (const left of readdirSync('.'))
  if (left.startsWith('.talos-packages-')) rmSync(left, { recursive: true, force: true })
const stage = mkdtempSync('.talos-packages-')
try {
  writeFileSync(`${stage}/bun.lock`, lock)
  writeFileSync(`${stage}/package.json`, JSON.stringify(JSON.parse(lock).workspaces['']))
  // Creating the agent after provisioning runs the same frozen install again, against the packages just installed.
  const dest = `${stage}/node_modules`
  if (existing) symlinkSync('../node_modules', dest)
  const result = Bun.spawnSync(
    [process.execPath, 'install', '--no-env-file', '--frozen-lockfile', '--ignore-scripts', '--linker=hoisted'],
    { cwd: stage, stdout: 'inherit', stderr: 'inherit' },
  )
  if (!result.success) process.exitCode = 1
  else if (!existing) {
    mkdirSync(`${dest}/@talos-app`)
    symlinkSync(target, `${dest}/${protocol}`)
    renameSync(dest, modules)
  } else if (readlinkSync(dest) !== '../node_modules' || readlinkSync(`${modules}/${protocol}`) !== target) {
    process.exitCode = 1
  }
} finally {
  rmSync(stage, { recursive: true, force: true })
}
