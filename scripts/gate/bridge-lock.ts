// bun --no-env-file scripts/gate/bridge-lock.ts --write
// The bridge and its local protocol package share one node_modules on first setup.
// Use the resolved edges (including resolved peers), never the ranges in peerDependencies.
import { readFileSync, writeFileSync } from 'node:fs'

type Versions = Record<string, string>
type Edges = { dependencies?: Versions; optionalDependencies?: Versions }
type Package = { resolution: { integrity: string; tarball?: string }; os?: string[]; cpu?: string[]; libc?: string[] }
type Lock = {
  importers: Record<string, { dependencies: Record<string, { version: string; specifier: string }> }>
  packages: Record<string, Package>
  snapshots: Record<string, Edges>
}

const output = 'scripts/bridge.lock'
const { importers, packages, snapshots } = Bun.YAML.parse(readFileSync('pnpm-lock.yaml', 'utf8')) as Lock
const roots = { ...importers['apps/bridge'].dependencies }
if (roots['@talos-app/protocol'].version !== 'link:../../packages/protocol') throw Error('Expected the local protocol')
delete roots['@talos-app/protocol']
for (const [name, pin] of Object.entries(importers['packages/protocol'].dependencies)) {
  if (roots[name] && roots[name].version !== pin.version) throw Error(`Conflicting direct dependency: ${name}`)
  roots[name] = pin
}

// Bun's text lock puts one version at the top and names other versions by the parent that needs them.
// Visit direct packages first. Two peer contexts for the same version need separate treatment.
const paths = new Map<string, string>()
const nested = new Set<string>()
const contexts = new Map<string, string>()
const entries = new Map<string, [string, string, Edges, string]>()
function pins(parent: string, deps: Versions) {
  const versions: Versions = {}
  for (const [name, ref] of Object.entries(deps)) {
    const version = ref.split('(')[0]
    const id = `${name}@${version}`
    const key = `${name}@${ref}`
    if (contexts.has(id) && contexts.get(id) !== key) throw Error(`Multiple peer contexts: ${id}`)
    contexts.set(id, key)
    const path = paths.has(name) && paths.get(name) !== key ? `${parent}/${name}` : name
    if (path !== name) {
      if (nested.has(parent)) throw Error(`Nested conflict: ${path}`)
      nested.add(path)
    }
    paths.set(path, key)
    versions[name] = version
  }
  return versions
}
const direct: Versions = {}
for (const [name, pin] of Object.entries(roots)) {
  if (pin.specifier !== pin.version.split('(')[0]) throw Error(`Expected a pinned version: ${name}`)
  direct[name] = pin.version
}
// In this agent SDK the API client appears only in sdk.d.ts. Keep the peer for typechecking in pnpm.
// A new SDK gets all its peers again until its runtime imports have been checked.
const typesOnly = direct['@anthropic-ai/claude-agent-sdk'].split('(')[0] === '0.3.299'
if (typesOnly) delete direct['@anthropic-ai/sdk']
const dependencies = pins('', direct)
for (const [path, key] of paths) {
  const id = key.split('(')[0]
  const pkg = packages[id]
  const integrity = pkg?.resolution.integrity
  if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) || pkg.os || pkg.cpu || pkg.libc || pkg.resolution.tarball)
    throw Error(`Expected a portable registry package: ${id}`)
  const edges: Edges = {}
  for (const kind of ['dependencies', 'optionalDependencies'] as const) {
    const deps = snapshots[key][kind]
    if (!deps) continue
    const runtime = { ...deps }
    if (typesOnly && path === '@anthropic-ai/claude-agent-sdk') delete runtime['@anthropic-ai/sdk']
    edges[kind] = pins(path, runtime)
  }
  entries.set(path, [id, '', edges, integrity])
}

const manifest = { name: 'bridge', dependencies }
const header = { lockfileVersion: 2, configVersion: 1, workspaces: { '': manifest } }
const lines = [...entries].map(([path, entry]) => `    ${JSON.stringify(path)}: ${JSON.stringify(entry)}`)
const lock = `${JSON.stringify(header, null, 2).slice(0, -2)},\n  "packages": {\n${lines.join(',\n')}\n  }\n}\n`
if (process.argv[2] === '--write') writeFileSync(output, lock)
else if (readFileSync(output, 'utf8') !== lock)
  throw Error(`${output} differs from pnpm-lock.yaml. Run bun --no-env-file scripts/gate/bridge-lock.ts --write`)
