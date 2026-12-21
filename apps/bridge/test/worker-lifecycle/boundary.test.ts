// gate-reads: apps/bridge/src/*
// The module's edge: outside apps/bridge/src/worker-lifecycle/ nothing reaches past index.ts, so nothing outside can tick the manager,
// build one, or write a session's state. (Inside, transitions.test.ts scans for state writes.)
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../../src')

function tsFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...tsFiles(p))
    else if (e.name.endsWith('.ts')) out.push(p)
  }
  return out
}

const outside = tsFiles(SRC).filter((f) => !relative(SRC, f).startsWith('worker-lifecycle/'))

function deepLifecycleImports(text: string): string[] {
  const file = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  function visit(node: ts.Node): void {
    let specifier: ts.Node | undefined
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier
    } else if (ts.isExternalModuleReference(node)) {
      specifier = node.expression
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      specifier = node.arguments[0]
    }
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const path = /(?:^|\/)worker-lifecycle\/(.+)$/.exec(specifier.text)?.[1]
      const target = path?.replace(/\.(?:ts|js)$/, '')
      if (target && target !== 'index') found.push(target)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

describe('the worker-lifecycle module from outside', () => {
  it('finds internal imports regardless of spelling', () => {
    expect(
      deepLifecycleImports(`
        import { WorkerManager } from "../worker-lifecycle/workers.ts"
        const implementation = await import("../worker-lifecycle/worker-repair")
        const hook = require("../worker-lifecycle/nested/testing")
        export { privateHelper } from "../worker-lifecycle/worker-launch.ts"
      `),
    ).toEqual(['workers', 'worker-repair', 'nested/testing', 'worker-launch'])
    expect(
      deepLifecycleImports(`
        // import "../worker-lifecycle/workers.ts"
        await import("../worker-lifecycle/index")
      `),
    ).toEqual([])
  })

  it('is imported through index.ts only', () => {
    const found: string[] = []
    for (const f of outside)
      for (const target of deepLifecycleImports(readFileSync(f, 'utf8'))) found.push(`${relative(SRC, f)} -> ${target}`)
    expect(found).toEqual([])
  })

  it('is built in one place: the supervisor command', () => {
    const builders = outside
      .filter((f) => /createWorkerLifecycle\(/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f))
    expect(builders).toEqual(['supervisor/cli.ts'])
  })

  it('has no other way in: nothing outside imports the test hooks or the manager by name', () => {
    const found = outside
      .filter((f) =>
        /\bWorkerManager\b/.test(
          readFileSync(f, 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/.*$/gm, ''),
        ),
      )
      .map((f) => relative(SRC, f))
    expect(found).toEqual([])
  })

  it('exports no manager and no dependency record: index.ts has the interface, the factory, the event log and two helpers', () => {
    const index = readFileSync(join(SRC, 'worker-lifecycle/index.ts'), 'utf8').replace(/\/\/.*$/gm, '')
    expect(index).not.toMatch(/WorkerManager|WorkerDeps|workers\.ts|worker-types/)
  })
})

describe('the manager inside it', () => {
  it('has no public way to start, park, stop, restart or tick a session: the lifecycle’s intents and heartbeat are the only callers', () => {
    const src = readFileSync(join(SRC, 'worker-lifecycle/workers.ts'), 'utf8')
    const declared = [...src.matchAll(/^ {2}(?:async )?(start|park|stop|restart|tick|noticesSettled)\(/gm)].map(
      (m) => m[1],
    )
    expect(declared).toEqual([])
  })
})
