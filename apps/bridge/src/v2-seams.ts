// Seams between the bridge's hot files (WP-V0) and the v2 feature folders. Inbound answers the
// signed reads through these on its readQueue; a missing service answers with a fixed error code. Builders implement
// them in their own folders (src/search/**, src/memory/**, src/health/**) and set them on the context in bridge.ts.
import type { ErrorCodeT, FrameOf, MessageRefT } from '@talos-app/protocol'

/** A read the service refuses, with the code the app shows (`bad_query`, `memory_not_found`, ...). */
export class ReadError extends Error {
  constructor(
    readonly code: ErrorCodeT,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

export type Body<
  T extends
    | 'search.results'
    | 'fs.listing'
    | 'files.listing'
    | 'files.file'
    | 'bug.context_result'
    | 'memory.listing'
    | 'memory.file'
    | 'memory.results'
    | 'memory.graph_result'
    | 'speak.result'
    | 'voice.local_result'
    | 'agent.signin_result'
    | 'thread.trace.response',
> = Omit<FrameOf<T>, 'v' | 'id' | 'ts' | 'type' | 'relay' | 'request_id'>

/** The answer the read-aloud service builds; inbound adds the envelope and `request_id`. */
export type SpeakBody = Body<'speak.result'>

/** The answer the local-voice service builds (src/voice/service.ts). */
export type VoiceLocalBody = Body<'voice.local_result'>

/** The answer to a sign-in to another agent (src/other-agents/signin.ts). */
export type AgentSignInBody = Body<'agent.signin_result'>

/** Settings, Voice on this Mac (src/voice/**). */
export interface VoiceLocalSeam {
  readonly available: boolean
  request(f: FrameOf<'voice.local'>): Promise<VoiceLocalBody>
}

/** WP-V2 (src/search/**). */
export interface SearchService {
  /** FTS5 probe passed: advertise `search/1`. */
  readonly available: boolean
  /** Byte-fit results. Throws ReadError(`bad_query` | `search_unavailable`). */
  query(f: FrameOf<'search.query'>): Promise<Body<'search.results'>>
  /**
   * `history.request` with `before_id` / `after_id` / `around_id` (the context view), paged on `ord`. Null = not
   * handled (the bridge falls back to the plain page).
   */
  history?(
    f: FrameOf<'history.request'>,
  ): { messages: import('@talos-app/protocol').MessageT[]; hasMore: boolean; hasNewer: boolean } | null
}

/** WP-V5 (src/memory/**). */
export interface MemoryService {
  /** FTS5 probe passed. The browser can still be switched off: see `enabled()`. */
  readonly available: boolean
  /** `memory.json.enabled && config.memory_browser`. */
  enabled(): boolean
  tree(f: FrameOf<'memory.tree'>): Promise<Body<'memory.listing'>>
  editPath?(rootId: string, path: string, size: number): string
  read(f: FrameOf<'memory.read'>): Promise<Body<'memory.file'>>
  search(f: FrameOf<'memory.search'>): Promise<Body<'memory.results'>>
  /** Every visible note and the links between them, for the 3D graph (memory/graph.ts). */
  graph?(cursor?: string, since?: string): Promise<Body<'memory.graph_result'>>
  /**
   * Re-checks the notes an owner message refers to: meta `memory_root`, `memory_path` (absolute), and
   * `memory_changed` when the sha differs; a ref no longer allowed is dropped with a note.
   */
  checkRefs(refs: MessageRefT[]): { meta: Record<string, string>; notes: string[] }
}

/** Read aloud (src/speak/**): the play button on an agent message. */
export interface SpeakServiceSeam {
  readonly available: boolean
  request(f: FrameOf<'speak.request'>): Promise<SpeakBody>
  /** A reply's `voice_text` audio, under the read-aloud parallel limit (waits for a slot). */
  synthesizeForReply(text: string, id: string): Promise<import('./tts.ts').TtsResult>
  /** A new agent message is final: made ahead of any tap when the voice costs nothing and a device looked at the thread lately. */
  madeAhead?(m: import('@talos-app/protocol').MessageT): void
  /** Puts away the read-aloud audio that is 12 hours old, on this Mac and on the relay. */
  sweep?(): Promise<void>
  /** Shutdown: stops a voice command kept running between pieces. */
  stop?(): void
  /** The voice read aloud uses now: the first step in line ('command', 'local' or 'say'); null when there is none (not a Mac, no command). */
  engine?(): 'command' | 'local' | 'say' | null
}

/** The folder picker (src/folders/**): folder names under the owner's home, for the signed device only. */
export interface FolderServiceSeam {
  readonly available: boolean
  list(f: Pick<FrameOf<'fs.list'>, 'path' | 'hidden'>): Promise<FolderBody>
}
export type FolderBody = Body<'fs.listing'>

/** The Files pane (src/files/**): a read-only look at one thread's folder, for the signed device only. */
export interface FilesServiceSeam {
  readonly available: boolean
  list(f: Pick<FrameOf<'files.list'>, 'thread_id' | 'path'>): Promise<Body<'files.listing'>>
  read(f: Pick<FrameOf<'files.read'>, 'thread_id' | 'path' | 'offset'>): Promise<Body<'files.file'>>
  refusesDropped(path: string): boolean
  /** The real path of one file the pane would open. */
  fencedFile(threadId: string, path: string): Promise<string>
}

/** The bug reporter's read (src/bug-context/**): the Mac's versions, filed errors and cleaned log tail, for the signed device only. */
export interface BugContextSeam {
  readonly available: boolean
  read(f: Pick<FrameOf<'bug.context'>, 'lines'>): BugContextBody
}
export type BugContextBody = Body<'bug.context_result'>

/** WP-V1 (src/health/**): advertises `health/1` and sends `health.beat`. */
export interface HealthService {
  readonly available: boolean
  stop?(): void
}

/** An SDK thread's trace (src/sdk-thread/trace.ts): "Behind the curtain". Read only; the page is the runner's own file. */
export interface ThreadTraceService {
  readonly mainAvailable?: boolean
  readonly available: boolean
  page(f: FrameOf<'thread.trace.request'>): Body<'thread.trace.response'>
}
