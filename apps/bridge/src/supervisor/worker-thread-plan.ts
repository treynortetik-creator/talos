// Two pieces of one thread start's plan, moved out of workers-wiring.ts's workerPlanner unchanged (that function stays under the size
// limit): the thread's MCP plan and, outside the agent folder, its system prompt.
import { realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkerPlanRequest } from '@talos-app/protocol'
import { workerMcpConfigPath } from '@talos-app/protocol'
import { writeFileAtomic } from '../fsutil.ts'
import { claudeMdExcludes, instructionsText } from '../worker/instruction-files.ts'
import { projectSettingsFiles } from '../worker/project-settings.ts'
import { lockedThreadMcp } from './locked-mcp.ts'
import { planWorkerMcp, type WorkerMcpPlan } from './worker-mcp.ts'
import { INSTRUCTION_FILES_MODE } from './worker-policy.ts'
import { workerPreamble } from './worker-preamble.ts'
import { workerSystemPromptPath } from './worker-spec.ts'
import type { PlannerInputs } from './workers-wiring.ts'

type PlanRequest = WorkerPlanRequest

function realOrNull(p: string): string | null {
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

/**
 * The thread's MCP plan, made from the thread folder as it really is (no list: none, and the launch is as before); with the extra lock
 * on, always one: Talos's own locked file, whether or not there is a list (locked-mcp.ts). Moved out of workerPlanner as it was.
 */
export function threadMcp(
  i: PlannerInputs,
  p: PlanRequest,
  locked: boolean,
  folder: string,
  isAgentFolder: boolean,
  others: string[],
  /** The thread's own plugins that are installed: switched on for this thread, so its MCP list judges their servers like any other plugin's. */
  ownPlugins: readonly string[] = [],
): { mcp: WorkerMcpPlan | null } | { refusal: string } {
  let mcp: WorkerMcpPlan | null = null
  if (locked) {
    const l = lockedThreadMcp(
      { ...i, configHome: i.configHome ?? i.userHome, folders: others },
      {
        threadId: p.thread.id,
        allow: p.thread.mcpAllow,
        baseEnv: p.baseEnv,
        folder,
        loadsProject: isAgentFolder,
        dry: p.dry === true,
        ownPlugins,
        ...(p.mcpOnlyTalos ? { onlyTalos: true } : {}),
        ...(p.mcpOmit ? { omit: p.mcpOmit } : {}),
      },
    )
    if ('refusal' in l) return { refusal: l.refusal }
    mcp = l.mcp
  } else {
    // no list: an mcp.json an earlier launch wrote (it holds server credentials) is not left on disk
    if (p.thread.mcpAllow === undefined && !p.dry)
      rmSync(workerMcpConfigPath(i.talosHome, p.thread.id), { force: true })
  }
  if (!locked && p.thread.mcpAllow !== undefined) {
    mcp = planWorkerMcp({
      allow: p.thread.mcpAllow,
      agentDir: i.agentDir,
      cwd: folder,
      home: i.configHome ?? i.userHome,
      claudeDir: i.claudeDir,
      talosHome: i.talosHome,
      threadId: p.thread.id,
      ownPlugins,
      ...(p.mcpOnlyTalos ? { onlyTalos: true } : {}),
      ...(p.mcpOmit ? { omit: p.mcpOmit } : {}),
    })
    if (!mcp) return { refusal: "the MCP list needs a talos-app server in the agent folder's .mcp.json" }
  }
  return { mcp }
}

/** The system prompt of a thread outside the agent folder: the preamble and its instruction files. Moved out of workerPlanner as it was. */
export function threadSystemPrompt(
  i: PlannerInputs,
  p: PlanRequest,
  folder: string,
  loaded: { folder: string }[],
  promptToken: string,
  sharedOk = true,
  fence?: string | null,
  /** A project's commands run in the lock (project-lock.ts). */
  locked = false,
): string {
  const instructions = instructionsText(
    folder,
    // a project's start at its own folder, never at those above it
    p.thread.project ? null : (realOrNull(i.userHome) ?? i.userHome),
    INSTRUCTION_FILES_MODE,
    promptToken,
    // what Claude Code loads itself as user memory, from Main's config folder and the owner's ~/.claude
    [...new Set([join(i.userHome, '.claude'), i.claudeDir].map((d) => realOrNull(d)).filter((d): d is string => !!d))],
    // the owner's claudeMdExcludes, from the user settings and the folder's own (as Claude Code would honour them)
    claudeMdExcludes([
      ...[join(i.userHome, '.claude'), i.claudeDir].flatMap((d) => [
        join(d, 'settings.json'),
        join(d, 'settings.local.json'),
      ]),
      ...loaded.flatMap((l) => projectSettingsFiles(l.folder)),
    ]),
  )
  // this file is only made outside the agent folder: the preamble names the state file by its absolute path
  const preamble =
    workerPreamble(
      i.agentDir,
      p.thread.id,
      folder,
      sharedOk,
      fence,
      p.thread.memory,
      p.thread.project,
      locked,
      p.thread.agent !== undefined,
    ) ?? ''
  const systemPrompt = [preamble, instructions.text].filter((x) => x !== '').join('\n\n')
  if (!p.dry) writeFileAtomic(workerSystemPromptPath(i.talosHome, p.thread.id), systemPrompt, 0o600)
  return systemPrompt
}
