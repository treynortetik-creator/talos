// The shared SDK contracts (src/sdk-host.ts): what a valid shape is, and that a wrong one is refused.
import { describe, expect, it } from 'vitest'
import {
  limitIdOfKind,
  type RateLimitT,
  SdkApprovalDecision,
  SdkDriverCapabilities,
  SdkHomePaths,
  type SdkHostPort,
  SdkPermissionAnswer,
  SdkPermissionAsk,
  SdkTraceItem,
  SdkUsageEvent,
  SPEND_LIMIT_KIND,
} from '../src/index.ts'

const ask = { requestId: 'req_1', thread: 'main', tool: 'Bash', input: { command: 'ls' }, kind: 'approval' }
const base = { seq: 1, at: '2026-12-04T10:00:00.000Z', status: 'completed' }
const q = { id: 'q1', header: 'Pick', question: 'Which one?', options: [{ label: 'A', description: 'first' }] }

describe('SdkPermissionAsk', () => {
  it('is keyed by requestId: toolUseId is optional, requestId is not', () => {
    expect(SdkPermissionAsk.safeParse(ask).success).toBe(true)
    expect(SdkPermissionAsk.safeParse({ ...ask, toolUseId: 'toolu_1' }).success).toBe(true)
    const { requestId: _r, ...noKey } = ask
    expect(SdkPermissionAsk.safeParse({ ...noKey, toolUseId: 'toolu_1' }).success).toBe(false)
    expect(SdkPermissionAsk.safeParse({ ...ask, requestId: '' }).success).toBe(false)
  })
  it('takes the kinds that name a tool', () => {
    for (const kind of ['approval', 'user_input'])
      expect(SdkPermissionAsk.safeParse({ ...ask, kind }).success).toBe(true)
    const { tool: _t, ...noTool } = ask
    expect(SdkPermissionAsk.safeParse(noTool).success).toBe(false)
  })
  it('carries the SDK safety and display fields through', () => {
    const r = SdkPermissionAsk.parse({
      ...ask,
      suppressAlwaysAllowRule: true,
      defaultToNo: true,
      matchedAskRule: { source: 'userSettings', toolName: 'Bash', ruleContent: 'rm *' },
      mcpServer: { name: 'files', source: 'project' },
      title: 'Claude wants to run ls',
      displayName: 'Run command',
      description: 'in /home/alex',
      decisionReason: 'safety check',
      blockedPath: '/home/alex/.ssh',
      agentId: 'agent_1',
    })
    expect(r.suppressAlwaysAllowRule).toBe(true)
    expect(r.defaultToNo).toBe(true)
    expect(r.matchedAskRule?.ruleContent).toBe('rm *')
    expect(r.mcpServer).toEqual({ name: 'files', source: 'project' })
    expect(r.blockedPath).toBe('/home/alex/.ssh')
  })
  it('an elicitation has no tool and no toolUseId, and carries its typed payload', () => {
    const e = {
      requestId: 'req_2',
      thread: 'main',
      input: null,
      kind: 'elicitation',
      elicitation: {
        serverName: 'files',
        message: 'Sign in',
        mode: 'url',
        url: 'https://example.test/auth',
        elicitationId: 'el_1',
      },
    }
    expect(SdkPermissionAsk.safeParse(e).success).toBe(true)
    const form = {
      ...e,
      elicitation: { serverName: 's', message: 'm', mode: 'form', requestedSchema: { type: 'object' } },
    }
    expect(SdkPermissionAsk.safeParse(form).success).toBe(true)
    const { elicitation: _e, ...noPayload } = e
    expect(SdkPermissionAsk.safeParse(noPayload).success).toBe(false)
    expect(
      SdkPermissionAsk.safeParse({ ...e, elicitation: { serverName: 's', message: 'm', mode: 'popup' } }).success,
    ).toBe(false)
  })
  it('a dialog carries its kind and payload, and a toolUseId only when it has one', () => {
    const d = {
      requestId: 'req_3',
      thread: 'main',
      input: null,
      kind: 'dialog',
      dialogKind: 'trust_folder',
      payload: { folder: '/home/alex' },
    }
    expect(SdkPermissionAsk.safeParse(d).success).toBe(true)
    expect(SdkPermissionAsk.safeParse({ ...d, toolUseId: 'toolu_9' }).success).toBe(true)
    const { payload: _p, ...noPayload } = d
    expect(SdkPermissionAsk.safeParse(noPayload).success).toBe(false)
    const { dialogKind: _k, ...noKind } = d
    expect(SdkPermissionAsk.safeParse(noKind).success).toBe(false)
  })
  it('takes questions and suggestions', () => {
    expect(
      SdkPermissionAsk.safeParse({ ...ask, kind: 'user_input', questions: [q], suggestions: [{ type: 'addRules' }] })
        .success,
    ).toBe(true)
  })
  it('refuses a kind it does not know, a bad thread id and an over-long question list', () => {
    expect(SdkPermissionAsk.safeParse({ ...ask, kind: 'telepathy' }).success).toBe(false)
    expect(SdkPermissionAsk.safeParse({ ...ask, thread: 'All' }).success).toBe(false)
    expect(SdkPermissionAsk.safeParse({ ...ask, thread: 'all' }).success).toBe(false)
    expect(
      SdkPermissionAsk.safeParse({ ...ask, questions: Array.from({ length: 50 }, () => ({ ...q, options: [] })) })
        .success,
    ).toBe(false)
    expect(SdkPermissionAsk.safeParse({ ...ask, defaultToNo: 'yes' }).success).toBe(false)
  })
})

describe('SdkPermissionAnswer', () => {
  it('carries the requestId it answers, and takes the four decisions', () => {
    for (const decision of ['accept', 'acceptForSession', 'decline', 'cancel'])
      expect(SdkPermissionAnswer.safeParse({ requestId: 'req_1', decision }).success).toBe(true)
    expect(SdkApprovalDecision.options).toEqual(['accept', 'acceptForSession', 'decline', 'cancel'])
    expect(SdkPermissionAnswer.safeParse({ decision: 'accept' }).success).toBe(false)
  })
  it('takes answers and feedback', () => {
    expect(
      SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'accept', answers: { q1: ['A'] }, feedback: 'ok' })
        .success,
    ).toBe(true)
  })
  it('refuses a decision it does not know (acceptAlways is not offered) and non-text feedback', () => {
    expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'acceptAlways' }).success).toBe(false)
    expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'yes' }).success).toBe(false)
    expect(SdkPermissionAnswer.safeParse({ requestId: 'r' }).success).toBe(false)
    expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'accept', feedback: 5 }).success).toBe(false)
  })
})

describe('SdkUsageEvent', () => {
  const tokens = { input: 10, output: 20, cacheRead: 30, cacheNew: 40 }
  it('takes a turn with tokens alone, and with cost', () => {
    expect(SdkUsageEvent.safeParse({ thread: 'main', turn: 3, tokens }).success).toBe(true)
    expect(SdkUsageEvent.safeParse({ thread: 'main', turn: 3, tokens, costUsd: 0.12 }).success).toBe(true)
  })
  it('one window on its own is a valid event (a rate-limit update with no turn)', () => {
    const r = SdkUsageEvent.safeParse({
      thread: 'main',
      limits: [{ id: 'weekly', usedPct: 42, resetsAt: '2026-12-08T00:00:00.000Z' }],
    })
    expect(r.success).toBe(true)
  })
  it('every window has its own resetsAt, ids session, weekly and weekly_<model>', () => {
    const r = SdkUsageEvent.parse({
      thread: 'main',
      limits: [
        { id: 'session', label: 'Session', usedPct: 10, resetsAt: '2026-12-04T15:00:00.000Z' },
        { id: 'weekly', usedPct: 20, resetsAt: '2026-12-08T00:00:00.000Z' },
        { id: 'weekly_opus', usedPct: 30, resetsAt: '2026-12-09T00:00:00.000Z' },
      ],
    })
    expect(r.limits?.map((w) => w.resetsAt)).toEqual([
      '2026-12-04T15:00:00.000Z',
      '2026-12-08T00:00:00.000Z',
      '2026-12-09T00:00:00.000Z',
    ])
  })
  it('takes a spend reading alone', () => {
    expect(
      SdkUsageEvent.safeParse({ thread: 'main', spend: { usedUsd: 12.5, limitUsd: 100, period: 'monthly' } }).success,
    ).toBe(true)
  })
  it('refuses an event with nothing in it, tokens without a turn, and more than six windows', () => {
    expect(SdkUsageEvent.safeParse({ thread: 'main' }).success).toBe(false)
    expect(SdkUsageEvent.safeParse({ thread: 'main', turn: 1 }).success).toBe(false)
    expect(SdkUsageEvent.safeParse({ thread: 'main', tokens }).success).toBe(false)
    const w = (i: number) => ({ id: `w${i}`, usedPct: 1 })
    expect(SdkUsageEvent.safeParse({ thread: 'main', limits: Array.from({ length: 7 }, (_, i) => w(i)) }).success).toBe(
      false,
    )
    expect(SdkUsageEvent.safeParse({ thread: 'main', limits: [] }).success).toBe(false)
  })
  it('refuses a bad count, percent, window id, time, period or cost', () => {
    expect(SdkUsageEvent.safeParse({ thread: 'main', turn: 1, tokens: { ...tokens, input: -1 } }).success).toBe(false)
    expect(SdkUsageEvent.safeParse({ thread: 'main', turn: 1, tokens: { ...tokens, output: 1.5 } }).success).toBe(false)
    expect(SdkUsageEvent.safeParse({ thread: 'main', turn: 1, tokens, costUsd: Number.NaN }).success).toBe(false)
    expect(SdkUsageEvent.safeParse({ thread: 'main', turn: 1, tokens, costUsd: -1 }).success).toBe(false)
    expect(SdkUsageEvent.safeParse({ thread: 'main', limits: [{ id: 'session', usedPct: 101 }] }).success).toBe(false)
    expect(SdkUsageEvent.safeParse({ thread: 'main', limits: [{ id: 'Session!', usedPct: 1 }] }).success).toBe(false)
    expect(
      SdkUsageEvent.safeParse({ thread: 'main', limits: [{ id: 'session', usedPct: 1, resetsAt: 'soon' }] }).success,
    ).toBe(false)
    expect(
      SdkUsageEvent.safeParse({ thread: 'main', spend: { usedUsd: 1, limitUsd: 2, period: 'hourly' } }).success,
    ).toBe(false)
  })
  it('takes what usage-readings keeps: up to six RateLimitT windows and the spend meter map onto one event', () => {
    const idOf = limitIdOfKind
    const readings: RateLimitT[] = [
      { kind: 'five_hour', percent: 11, resets_at: '2026-12-04T15:00:00.000Z', as_of: '2026-12-04T10:00:00.000Z' },
      { kind: 'seven_day', percent: 22, resets_at: '2026-12-08T00:00:00.000Z' },
      { kind: 'seven_day_opus', percent: 33, resets_at: '2026-12-09T00:00:00.000Z' },
      { kind: 'seven_day_sonnet', percent: 44 },
      { kind: 'extra', percent: 55 },
      { kind: SPEND_LIMIT_KIND, percent: 100, used_usd: 150, limit_usd: 100, period: 'monthly' },
    ]
    const spendRow = readings.find((r) => r.kind === SPEND_LIMIT_KIND)
    const ev = {
      thread: 'main',
      limits: readings.flatMap((r) =>
        r.percent === undefined
          ? []
          : [
              {
                id: idOf(r.kind),
                usedPct: r.percent,
                ...(r.resets_at ? { resetsAt: r.resets_at } : {}),
                ...(r.as_of ? { asOf: r.as_of } : {}),
              },
            ],
      ),
      ...(spendRow?.used_usd !== undefined && spendRow.limit_usd !== undefined && spendRow.period
        ? { spend: { usedUsd: spendRow.used_usd, limitUsd: spendRow.limit_usd, period: spendRow.period } }
        : {}),
    }
    const r = SdkUsageEvent.safeParse(ev)
    expect(r.success).toBe(true)
    expect(ev.limits.map((w) => w.id)).toEqual([
      'session',
      'weekly',
      'weekly_opus',
      'weekly_sonnet',
      'extra',
      'spend_limit',
    ])
  })
})

describe('SdkTraceItem', () => {
  const valid: Record<string, unknown> = {
    assistant_message: { type: 'assistant_message', text: 'hello' },
    user_message: { type: 'user_message', text: 'hi' },
    tool: {
      type: 'tool',
      toolUseId: 'toolu_1',
      parentToolUseId: 'toolu_0',
      toolName: 'Bash',
      input: { command: 'ls' },
      output: 'a\nb',
      isError: false,
    },
    approval_request: {
      type: 'approval_request',
      requestId: 'req_1',
      toolUseId: 'toolu_1',
      tool: 'Bash',
      prompt: 'run ls?',
      options: [{ decision: 'accept', label: 'Allow' }],
      decision: 'accept',
    },
    elicitation_as_approval: { type: 'approval_request', requestId: 'req_2', kind: 'elicitation', prompt: 'Sign in' },
    user_input_request: { type: 'user_input_request', requestId: 'req_3', questions: [q], answers: { q1: ['A'] } },
    dynamic_tool: { type: 'dynamic_tool', toolName: null, input: { x: 1 }, output: 'y' },
    turn_result: {
      type: 'turn_result',
      subtype: 'success',
      isError: false,
      permissionDenials: ['Bash'],
      usage: { input: 1, output: 2, cacheRead: 3, cacheNew: 4 },
    },
    session_init: {
      type: 'session_init',
      permissionMode: 'default',
      mcpServers: [{ name: 'a', status: 'connected' }],
      hasReadInbound: true,
      hasReply: true,
    },
    compact_boundary: { type: 'compact_boundary', trigger: 'manual', preTokens: 120000, postTokens: 9000 },
    api_retry: {
      type: 'api_retry',
      status: 'running',
      attempt: 2,
      maxRetries: 10,
      delayMs: 500,
      errorStatus: 503,
      error: 'server_error',
    },
    api_retry_no_http: {
      type: 'api_retry',
      status: 'running',
      attempt: 1,
      maxRetries: 10,
      delayMs: 0,
      errorStatus: null,
      error: 'unknown',
      noResponse: true,
    },
    error: { type: 'error', text: 'child died' },
  }
  it.each(Object.entries(valid))('takes a %s item', (_n, item) => {
    expect(SdkTraceItem.safeParse({ ...base, ...(item as object) }).success).toBe(true)
  })
  it('keys an ask item by requestId: a missing requestId is refused, a missing toolUseId is not', () => {
    const { requestId: _r, ...noKey } = valid.approval_request as Record<string, unknown>
    expect(SdkTraceItem.safeParse({ ...base, ...noKey }).success).toBe(false)
    const { toolUseId: _t, ...noTool } = valid.user_input_request as Record<string, unknown>
    expect(SdkTraceItem.safeParse({ ...base, ...noTool }).success).toBe(true)
    const { requestId: _q, ...noKey2 } = valid.user_input_request as Record<string, unknown>
    expect(SdkTraceItem.safeParse({ ...base, ...noKey2 }).success).toBe(false)
  })
  it('takes every status T3 has', () => {
    for (const status of ['idle', 'pending', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'interrupted'])
      expect(SdkTraceItem.safeParse({ ...base, status, type: 'error', text: 'x' }).success).toBe(true)
  })
  it('refuses a missing seq, a seq of 0, a missing at or status, and a status it does not know', () => {
    const item = { type: 'error', text: 'x' }
    expect(SdkTraceItem.safeParse({ ...base, ...item, seq: 0 }).success).toBe(false)
    expect(SdkTraceItem.safeParse({ ...base, ...item, seq: 1.5 }).success).toBe(false)
    const { seq: _s, ...noSeq } = base
    expect(SdkTraceItem.safeParse({ ...noSeq, ...item }).success).toBe(false)
    const { at: _a, ...noAt } = base
    expect(SdkTraceItem.safeParse({ ...noAt, ...item }).success).toBe(false)
    const { status: _t, ...noStatus } = base
    expect(SdkTraceItem.safeParse({ ...noStatus, ...item }).success).toBe(false)
    expect(SdkTraceItem.safeParse({ ...base, ...item, status: 'done' }).success).toBe(false)
  })
  it('refuses an unknown type and a type with a missing own field', () => {
    expect(SdkTraceItem.safeParse({ ...base, type: 'file_change', text: 'x' }).success).toBe(false)
    expect(SdkTraceItem.safeParse({ ...base, type: 'tool', toolName: 'Bash', input: {} }).success).toBe(false)
    expect(SdkTraceItem.safeParse({ ...base, type: 'assistant_message' }).success).toBe(false)
  })
  it('refuses a compact boundary with an unknown trigger or a negative size', () => {
    const ok = valid.compact_boundary as object
    expect(SdkTraceItem.safeParse({ ...base, ...ok, trigger: 'sometimes' }).success).toBe(false)
    expect(SdkTraceItem.safeParse({ ...base, ...ok, preTokens: -1 }).success).toBe(false)
  })
  it('refuses an api_retry with a bad status, a negative or fractional count, a long error or a missing field', () => {
    const ok = valid.api_retry as Record<string, unknown>
    const bad = (o: Record<string, unknown>) => SdkTraceItem.safeParse({ ...base, ...ok, ...o }).success
    expect(bad({ errorStatus: 99 })).toBe(false)
    expect(bad({ errorStatus: 600 })).toBe(false)
    expect(bad({ errorStatus: 503.5 })).toBe(false)
    expect(bad({ attempt: -1 })).toBe(false)
    expect(bad({ maxRetries: 1.5 })).toBe(false)
    expect(bad({ delayMs: -5 })).toBe(false)
    expect(bad({ error: 'x'.repeat(65) })).toBe(false)
    expect(bad({ noResponse: 'yes' })).toBe(false)
    const { attempt: _a, ...noAttempt } = ok
    expect(SdkTraceItem.safeParse({ ...base, ...noAttempt }).success).toBe(false)
  })
  it('refuses a negative token count in a turn result', () => {
    const bad = { ...(valid.turn_result as object), usage: { input: -1, output: 0, cacheRead: 0, cacheNew: 0 } }
    expect(SdkTraceItem.safeParse({ ...base, ...bad }).success).toBe(false)
  })
})

describe('SdkDriverCapabilities', () => {
  const caps = {
    ownerApprovals: true,
    usage: true,
    trace: true,
    liveTerminal: 'switch',
    resume: true,
    interrupt: true,
    steer: 'steer',
  }
  it('takes the flags the SDK driver has', () => expect(SdkDriverCapabilities.safeParse(caps).success).toBe(true))
  it('refuses a flag it does not know the value of', () => {
    expect(SdkDriverCapabilities.safeParse({ ...caps, liveTerminal: 'always' }).success).toBe(false)
    expect(SdkDriverCapabilities.safeParse({ ...caps, steer: 'inject' }).success).toBe(false)
    expect(SdkDriverCapabilities.safeParse({ ...caps, resume: 'yes' }).success).toBe(false)
    const { trace: _t, ...rest } = caps
    expect(SdkDriverCapabilities.safeParse(rest).success).toBe(false)
  })
})

describe('SdkHostPort', () => {
  const paths = {
    home: '/home/alex/.talos',
    threadsDir: '/home/alex/.talos/threads',
    workersFile: '/home/alex/.talos/sdk-workers.json',
  }
  it('has home paths as data, and a host fills its functions (sealOk and plan are required)', () => {
    expect(SdkHomePaths.safeParse(paths).success).toBe(true)
    expect(SdkHomePaths.safeParse({ home: '' }).success).toBe(false)
    const host: SdkHostPort = {
      claudePath: () => '/home/alex/bin/claude',
      loginEnv: () => ({ PATH: '/usr/bin' }),
      homePaths: paths,
      sealOk: () => true,
      plan: () => ({ refused: { code: 'start_failed', detail: 'none' } }),
      post: async () => 'sent',
      audit: () => {},
    }
    expect(host.sealOk()).toBe(true)
    expect(host.sandboxProfilePath).toBeUndefined()
    // @ts-expect-error a host without sealOk does not compile
    const noSeal: SdkHostPort = { ...host, sealOk: undefined }
    expect(noSeal).toBeDefined()
  })
})
