// gate-reads: apps/bridge/src/worker-lifecycle/*
// Every change of a thread session's state goes through transitions.ts: a legal move lands, any other is refused and audited, and
// nothing else in the module assigns a state.
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WORKER_TRANSITIONS, type WorkerEntryT, WorkerState, type WorkerStateT } from '@talos-app/protocol'
import ts from 'typescript'
import { enterAt, legalMove, moveTo } from '../../src/worker-lifecycle/transitions.ts'

const STATES = WorkerState.options as readonly WorkerStateT[]
const entry = (state: WorkerStateT): WorkerEntryT =>
  enterAt(state, {
    session_id: null,
    previous_ids: [],
    tmux: 't-trip',
    pane_pid: 0,
    cwd: '/home/alex/trip',
    model: 'inherit',
    started_at: null,
    last_turn_at: null,
    parked_at: null,
    restarts: [],
    error: null,
  })

describe('every move of a session', () => {
  it('is one WORKER_TRANSITIONS allows, over every pair of states', () => {
    for (const from of STATES)
      for (const to of STATES) {
        const audits: Array<[string, Record<string, string> | undefined]> = []
        const w = { id: 'trip', entry: entry(from) }
        const ok = moveTo(w, to, (e, f) => audits.push([e, f]))
        const allowed = from === to || WORKER_TRANSITIONS[from].includes(to)
        expect(ok, `${from} -> ${to}`).toBe(allowed)
        expect(legalMove(from, to), `${from} -> ${to}`).toBe(WORKER_TRANSITIONS[from].includes(to))
        expect(w.entry.state, `${from} -> ${to}`).toBe(allowed ? to : from)
        expect(audits, `${from} -> ${to}`).toEqual(allowed ? [] : [['worker_bug', { thread: 'trip', from, to }]])
      }
  })

  it('a restart goes through park: live to starting is refused', () => {
    expect(legalMove('live', 'parking')).toBe(true)
    expect(legalMove('live', 'starting')).toBe(false)
  })

  it('a state the table does not know cannot be entered at', () => {
    expect(() => enterAt('bogus' as WorkerStateT, entry('off'))).toThrow('not a session state')
    expect(() => enterAt('__proto__' as WorkerStateT, entry('off'))).toThrow('not a session state')
    for (const s of STATES) expect(enterAt(s, entry('off')).state).toBe(s)
  })

  it('an illegal move leaves the rest of the entry as it was', () => {
    const w = { id: 'trip', entry: { ...entry('off'), pane_pid: 77 } }
    expect(moveTo(w, 'live', () => {})).toBe(false)
    expect(w.entry).toEqual({ ...entry('off'), pane_pid: 77 })
  })
})

function member(node: ts.Expression, name: string): node is ts.PropertyAccessExpression | ts.ElementAccessExpression {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === name
  return (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    node.argumentExpression.text === name
  )
}

function entryTarget(node: ts.Expression): boolean {
  return member(node, 'entry') || (ts.isIdentifier(node) && node.text === 'entry')
}

function assigns(node: ts.Node): node is ts.BinaryExpression {
  return (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  )
}

function entryLiteral(node: ts.ObjectLiteralExpression, stateIndex: number): boolean {
  const parent = node.parent
  if (assigns(parent) && parent.right === node && entryTarget(parent.left)) return true
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) && parent.name.text === 'entry') return true
  if (
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    ts.isIdentifier(parent.expression.expression) &&
    parent.expression.expression.text === 'Object' &&
    parent.expression.name.text === 'assign'
  ) {
    const [target] = parent.arguments
    if (target && target !== node && entryTarget(target)) return true
  }
  return node.properties.some(
    (property, index) =>
      (index < stateIndex && ts.isSpreadAssignment(property)) ||
      (property.name && ts.isIdentifier(property.name) && property.name.text === 'session_id'),
  )
}

function stateWrites(text: string): number[] {
  const file = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true)
  const found: number[] = []
  function visit(node: ts.Node): void {
    const writesMember = assigns(node) && member(node.left, 'state') && entryTarget(node.left.expression)
    const writesLiteral =
      ts.isObjectLiteralExpression(node) &&
      node.properties.some((property, index) => {
        if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) return false
        if (
          !(ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) ||
          property.name.text !== 'state'
        )
          return false
        if (ts.isPropertyAssignment(property)) {
          const value = property.initializer
          if (
            (ts.isIdentifier(value) && (value.text === 'to' || value.text === 'next')) ||
            (ts.isStringLiteralLike(value) && WorkerState.safeParse(value.text).success)
          )
            return true
        }
        return entryLiteral(node, index)
      })
    if (writesMember || writesLiteral) found.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

describe('no other file writes a state', () => {
  it('finds state writes expressed as copies, shorthand, assignments, and merges', () => {
    for (const source of [
      'w.entry = { ...e, state: next }',
      'w.entry = { ...e, state }',
      'Object.assign(w.entry, { state: next })',
      'w.entry["state"] = next',
      'return { ...e, state }',
      'let replacement = { state: "live" }',
      'entry.state = next',
      'const entry = { state: next, session_id: null }',
    ])
      expect(stateWrites(source), source).toHaveLength(1)
    expect(stateWrites('const now = w.entry.state; w.entry.state === to')).toEqual([])
    expect(stateWrites('const view = { state: w.entry.state }')).toEqual([])
    expect(stateWrites('const pointer = { state: s, ...more }')).toEqual([])
  })

  it('only transitions.ts assigns entry.state or builds an entry at a state', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '../../src/worker-lifecycle')
    const found: string[] = []
    for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.ts')) continue
      const path = join(file.parentPath, file.name)
      const name = relative(dir, path)
      if (name === 'transitions.ts') continue
      for (const line of stateWrites(readFileSync(path, 'utf8'))) found.push(`${name}:${line}`)
    }
    expect(found).toEqual([])
  })
})
