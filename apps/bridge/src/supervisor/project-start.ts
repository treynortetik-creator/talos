// What a project thread (packages/protocol/src/projects.ts) starts with, and what is closed to it. It starts from its own folder: that
// folder's instruction files, its own state file there, the owner's user settings and the Talos tools. Not with the agent's instructions,
// automatic memory, pointers to notes or leave to edit the shared notes. While "May open the agent's folder" is off, Read and Edit are
// denied on the agent's folder, its automatic memory and its saved conversations. Those rules hold the file tools; on a Mac project-lock.ts
// holds the commands. The Mac's twin is ProjectStart.swift; packages/protocol/fixtures/projects.json is for both.
import { join } from 'node:path'
import { HANDOVER_FILE, type ProjectSettings } from '@talos-app/protocol'
import { mainClaudeDir } from '../claude-dir.ts'
import { agentDirFromEnv } from '../last-good.ts'
import { realFileOrNull } from '../real-file.ts'
import { projectSlug } from '../router/worker-context.ts'
import { type MainAutoMemory, mainAutoMemory } from './main-auto-memory.ts'
import { fenceDenyRules, fenceSafe, foldsCase } from './worker-policy.ts'

export const PROJECT_FOLDER_REFUSED =
  "a project's folder can't be the agent's folder, or be inside it or around it; choose another folder"

/** Why `folder` can't be a project's: it is the agent's, or one of the two is inside the other, as they really lie. Null: it can. */
export function projectFolderProblem(folder: string, agentDir: string): string | null {
  const f = realFileOrNull(folder) ?? folder
  const a = realFileOrNull(agentDir) ?? agentDir
  const fold = foldsCase(f) || foldsCase(a)
  const norm = (p: string) => `${(fold ? p.normalize('NFC').toLowerCase() : p).replace(/\/+$/, '')}/`
  return norm(f).startsWith(norm(a)) || norm(a).startsWith(norm(f)) ? PROJECT_FOLDER_REFUSED : null
}

/** The folders closed to a project while it may not open the agent's folder. */
export function closedToProject(agentDir: string, claudeDirs: readonly string[], memory?: MainAutoMemory): string[] {
  const agent = realFileOrNull(agentDir) ?? agentDir
  const own = memory && 'autoMemoryDirectory' in memory ? [memory.autoMemoryDirectory] : []
  return [
    ...new Set([
      agentDir,
      ...claudeDirs.flatMap((d) => [agent, agentDir].map((a) => join(d, 'projects', projectSlug(a)))),
      ...own,
    ]),
  ]
}

/** The same folders as the bridge itself knows them: what a project may not send either (tools/send.ts). */
export function closedToSend(userHome: string, claudeConfig: string | undefined): string[] {
  const agentDir = agentDirFromEnv(process.env)
  if (!agentDir) return []
  const claudeDir = mainClaudeDir(claudeConfig ? { CLAUDE_CONFIG_DIR: claudeConfig } : {}, userHome)
  const dirs = [join(userHome, '.claude'), claudeDir]
  return closedToProject(agentDir, dirs, mainAutoMemory(claudeDir, agentDir, userHome))
}

/** The deny rules on those folders, or the first folder no rule can name: a project never starts with a part of it open. */
export function closedRules(folders: readonly string[]): { deny: string[] } | { unnameable: string } {
  const bad = folders.find((f) => !fenceSafe(f))
  return bad === undefined ? { deny: [...new Set(folders.flatMap(fenceDenyRules))] } : { unnameable: bad }
}

/** For a project whose commands run in the lock (project-lock.ts): what can't run in there, so it is not tried first. */
const LOCKED_COMMANDS =
  "Your commands can't open it either. A program that makes a sandbox of its own can't do that in them (`sandbox_apply: Operation not permitted`): start a browser with `--no-sandbox`, and Swift with `swift build --disable-sandbox`. `brew install` and `brew services` don't work in them: give the owner that command alone in a ```bash block; it gets a play button that runs it."

const COMMIT_NAME =
  'Before your first commit, run `git config user.name` and `git config user.email`, each as a command by itself with nothing added. If one is empty, ask the owner once which name and address to use for this project and set both with `git config`. Never take the address of the Claude sign-in for it.'

/** What goes without a card (sdk-thread/no-card.ts), so the agent takes that way first. */
const AUTO_WRITES =
  "While the owner's setting is Auto, files you make or change in your folder with your file tools, and plain folders you make with `mkdir`, may go through without a question. Hidden files, files a tool runs or takes up by itself (such as `package.json`), other commands that change something and every change outside the folder still ask. Just looking at files mostly goes without a question, but not in folders that are closed to you."

/** A project's opening text. `locked`: its commands run in the lock. */
export const projectOpening = (
  id: string,
  stateFile: string,
  agentDir: string,
  p: ProjectSettings,
  locked = false,
): string =>
  [
    `You are the session for the Talos project "${id}". Work in its folder.`,
    `Keep ${stateFile} current (under 8,000 characters). Use the supplied LIVE STATE first. Read the file only if that state is missing, cut short, has changed or lacks detail you need. Use your file tools for it, not a command: most commands ask the owner first. What a switch lets you do is how it is today: don't note it as a rule.`,
    AUTO_WRITES,
    `If ${HANDOVER_FILE} is in the folder, read it before your first answer: it says where things stand.`,
    'Your own thread: `read_thread` gives what was written since it became a project. For what is older add `older: true`; the owner is asked first.',
    p.lookup
      ? "What the owner's agent knows: look it up with `memory_lookup` when you need it."
      : "Looking things up in the agent's memory is off for this project. A note the owner attaches opens with `memory_lookup`.",
    p.agentFolder
      ? `You may open the agent's folder: ${agentDir}. No git commands there.`
      : "The agent's own folder is closed to this project.",
    COMMIT_NAME,
    ...(locked ? [LOCKED_COMMANDS] : []),
  ].join('\n')
