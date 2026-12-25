// The list of added tools as the app reads it from the Mac, for the sheet and for a thread's tool list.
import { MCP_ADDED_FEATURE, type McpAddedRowT } from '@talos-app/protocol'
import { useCallback, useEffect, useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { macWords } from '../../lib/hostWords.ts'
import { useFeature } from '../../lib/v2Client.ts'

export const ADDED_TOOLS_TEXT = {
  get offline() {
    return macWords("Your Mac is offline, so the list of tools can't be read or changed now.")
  },
  updateMac: 'Update Talos on your Mac to add tools here.',
  failed: "Your Mac couldn't be asked. Try again.",
} as const

export const failureWords = (e: unknown): string =>
  e instanceof TalosClientError && e.code === 'mac_offline' ? ADDED_TOOLS_TEXT.offline : ADDED_TOOLS_TEXT.failed

export function useAddedTools() {
  const client = useTalosClient()
  const feature = useFeature(MCP_ADDED_FEATURE)
  const api = client.mcpAdded
  const [rows, setRows] = useState<McpAddedRowT[] | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const ready = feature === 'on' && !!api

  const reload = useCallback(async () => {
    if (!ready || !api) return
    try {
      const a = await api.list()
      setRows(a.servers)
      setProblem(a.error ?? null)
    } catch (e) {
      setProblem(failureWords(e))
    }
  }, [ready, api])

  useEffect(() => {
    let alive = true
    if (ready && api)
      api.list().then(
        (a) => {
          if (!alive) return
          setRows(a.servers)
          setProblem(a.error ?? null)
        },
        (e) => alive && setProblem(failureWords(e)),
      )
    return () => {
      alive = false
    }
  }, [ready, api])

  return { feature, api, rows, setRows, problem, setProblem, reload, ready }
}

/** The names of the tools added from the app (empty until they are read, and when the Mac cannot say). */
export function useAddedToolNames(): string[] {
  const { rows } = useAddedTools()
  return rows?.map((r) => r.name) ?? []
}
