// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
import { describe, expect, it } from 'bun:test'
import assert from 'node:assert/strict'
import {
  CLAUDE_READ_ONLY_ALLOWED_TOOLS,
  ClaudeBackgroundWorkBlocksQueryReplacementError,
  claudeEffectiveQueryPolicyKey,
  claudeRuntimeQueryPolicyForRuntimePolicy,
} from '../../src/sdk-thread/query-policy.ts'

describe('Claude runtime query policy', () => {
  it('maps canonical read-only never policy to Claude dontAsk with read-only tools', () => {
    const queryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy({
      runtimeMode: 'full-access',
      interactionMode: 'default',
      approvalPolicy: 'never',
      sandboxPolicy: {
        type: 'readOnly',
        access: { type: 'fullAccess' },
        networkAccess: false,
      },
    })

    assert.deepEqual(queryPolicy, {
      permissionMode: 'dontAsk',
      tools: CLAUDE_READ_ONLY_ALLOWED_TOOLS,
      allowedTools: CLAUDE_READ_ONLY_ALLOWED_TOOLS,
      installPermissionCallback: false,
    })
  })

  it('does not auto-allow reads for canonical restricted read-only never policy', () => {
    const queryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy({
      runtimeMode: 'full-access',
      interactionMode: 'default',
      approvalPolicy: 'never',
      sandboxPolicy: {
        type: 'readOnly',
        access: {
          type: 'restricted',
          includePlatformDefaults: false,
          readableRoots: [],
        },
        networkAccess: false,
      },
    })

    assert.deepEqual(queryPolicy, {
      permissionMode: 'dontAsk',
      tools: CLAUDE_READ_ONLY_ALLOWED_TOOLS,
      installPermissionCallback: false,
    })
  })

  it('maps default full-access policy to Claude bypass permissions', () => {
    const queryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy({
      runtimeMode: 'full-access',
      interactionMode: 'default',
    })

    assert.deepEqual(queryPolicy, {
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      installPermissionCallback: false,
    })
  })

  it('keeps approval checks when Full access must fall back to an allowed Claude mode', () => {
    const runtimePolicy = {
      runtimeMode: 'full-access',
      interactionMode: 'default',
      approvalPolicy: 'never',
    } as const

    assert.deepEqual(
      claudeRuntimeQueryPolicyForRuntimePolicy(runtimePolicy, {
        bypassDisabled: true,
        autoDisabled: false,
      }),
      { permissionMode: 'auto', installPermissionCallback: true },
    )
    assert.deepEqual(
      claudeRuntimeQueryPolicyForRuntimePolicy(runtimePolicy, {
        bypassDisabled: true,
        autoDisabled: true,
      }),
      { permissionMode: 'default', installPermissionCallback: true },
    )
  })

  it('keeps approval-required mode interactive with danger-full-access sandboxing', () => {
    const queryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy({
      runtimeMode: 'approval-required',
      interactionMode: 'default',
      sandboxPolicy: {
        type: 'dangerFullAccess',
      },
    })

    assert.deepEqual(queryPolicy, {
      permissionMode: 'default',
      installPermissionCallback: true,
    })
  })
  it('asks before plan-mode writes, even under full access', () => {
    expect(claudeRuntimeQueryPolicyForRuntimePolicy({ runtimeMode: 'full-access', interactionMode: 'plan' })).toEqual({
      permissionMode: 'plan',
      installPermissionCallback: true,
    })
  })
  it('keeps the callback for tools outside acceptEdits', () => {
    expect(
      claudeRuntimeQueryPolicyForRuntimePolicy({ runtimeMode: 'auto-accept-edits', interactionMode: 'default' }),
    ).toEqual({
      permissionMode: 'acceptEdits',
      installPermissionCallback: true,
    })
  })
  it('explains why a query with background work cannot be replaced', () => {
    expect(new ClaudeBackgroundWorkBlocksQueryReplacementError().message).toContain('Wait for them to finish')
  })
  it('invalidates live-query reuse when MCP credentials rotate or tracked folders change', () => {
    const policy = claudeRuntimeQueryPolicyForRuntimePolicy({
      runtimeMode: 'approval-required',
      interactionMode: 'default',
    })
    const overrides = (credential: string) => ({
      mcpServers: {
        talos: { type: 'http' as const, url: 'https://example.com/mcp', headers: { Authorization: credential } },
      },
    })
    const initialKey = claudeEffectiveQueryPolicyKey(policy, overrides('initial'))
    expect(claudeEffectiveQueryPolicyKey(policy, overrides('rotated'))).not.toBe(initialKey)
    expect(claudeEffectiveQueryPolicyKey(policy, { ...overrides('initial'), allowedTools: ['Read'] })).not.toBe(
      initialKey,
    )
    const keyFor = (path: string) =>
      claudeEffectiveQueryPolicyKey(policy, overrides('initial'), {
        folders: [{ name: 'api', path, isGitRepository: true }],
        extraRoots: [path],
      })
    expect(keyFor('/repos/api')).not.toBe(initialKey)
    expect(keyFor('/repos/api')).not.toBe(keyFor('/repos/api-moved'))
    expect(keyFor('/repos/api')).toBe(keyFor('/repos/api'))
  })
})
