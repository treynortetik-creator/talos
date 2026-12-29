// v2 feature seams for the UI. FROZEN after WP-V0 (V2/V5 may extend, not change).
//   `lib/fakeV2.ts` implements both clients in memory and is wired into fakeClient. WP-V2 / WP-V5 add the socket
//   versions and make `TalosClient.search` / `.memory` required.
// Every call sends one signed owner frame and rejects with `TalosClientError` on `error{code}`
// (`mac_offline`, `search_unavailable`, `bad_query`, `memory_off`, `memory_not_found`).
import {
  type AttachmentRefT,
  type BugReportBodyT,
  type BugReportDestinationT,
  type DocumentHistoryT,
  type DocumentTarget,
  type DocumentVersion,
  type FilesSentFiltersT,
  type FilesZipEntryT,
  HEALTH_FEATURE,
  MAIN_TAKE_FEATURE,
  type McpAddedCandidateT,
  type McpAddedRowT,
  type McpAddedServerT,
  type MemoryEntryT,
  type MemoryHitT,
  type MemoryIndexInfoT,
  type MemoryLinkT,
  type MemoryRootInfoT,
  type MessageT,
  type OvernightNotesT,
  type PresenceT,
  REWIND_FEATURE,
  type SearchFiltersT,
  type SearchHitT,
  type SentFileT,
  SHARE_FEATURE,
  type SpeakMark,
  type WidgetT,
  type WidgetTickT,
} from '@talos-app/protocol'
import { useTalos } from './client.ts'

export type SearchSortT = 'relevance' | 'newest'
export type SearchIndexStateT = 'ready' | 'indexing' | 'dirty'

export interface SearchClient {
  /** `search.query` -> `search.results`. */
  search(args: {
    q: string
    filters: SearchFiltersT
    sort: SearchSortT
    cursor: string | null
    limit: number
  }): Promise<{ hits: SearchHitT[]; nextCursor: string | null; totalEstimate: number; index: SearchIndexStateT }>
  /** `history.request` with `around_id` / `before_id` / `after_id`: the past-conversation view. */
  context(
    threadId: string,
    args: { aroundId?: string; beforeId?: string; afterId?: string },
  ): Promise<{ messages: MessageT[]; hasMore: boolean; hasNewer: boolean }>
}

export interface MemoryClient {
  /** `memory.tree`; `rootId: null` lists the roots, `path: ''` is the top of a root. */
  tree(
    rootId: string | null,
    path: string,
    cursor: string | null,
  ): Promise<{ roots?: MemoryRootInfoT[]; entries: MemoryEntryT[]; nextCursor: string | null }>
  /** `memory.read`: one chunk from a UTF-8 byte offset; `nextOffset: null` = end. */
  read(
    rootId: string,
    path: string,
    offset: number,
  ): Promise<{
    text: string
    mime: string
    size: number
    mtime: string
    sha256: string
    readOnly?: boolean
    history?: DocumentHistoryT
    nextOffset: number | null
    links?: MemoryLinkT[]
  }>
  /** `memory.search`; `rootIds: []` = all roots. */
  search(
    q: string,
    rootIds: string[],
    cursor: string | null,
    limit: number,
  ): Promise<{ hits: MemoryHitT[]; nextCursor: string | null; index: SearchIndexStateT }>
  /** `memory.graph`: every visible note and the links between them, for Memory's list and graph. Checked against the frame schema. */
  graph?(): Promise<MemoryGraph>
}

/** Every note Memory shows: notes by index, links as index pairs; `total` counts every visible note. */
export type MemoryGraph = {
  roots: Array<{ id: string; label: string }>
  nodes: Array<{ root: number; path: string; title: string }>
  edges: Array<[number, number]>
  total: number
  truncated: boolean
  /** One for each note: its place in MEMORY_NOTE_GROUPS, and when it changed (seconds). Absent from an older Mac. */
  groups?: number[]
  changed?: number[]
}

/** What the Mac answered to one `speak.request`. `working` means ask again; an unknown state from a newer Mac reads as `working`. */
export type SpeakAnswer =
  | {
      state: 'ready'
      /** The whole message as one file. A Mac that read it in pieces also lists them (`parts`) and the app plays those. */
      media: AttachmentRefT
      parts?: AttachmentRefT[]
      /** Which line of the message is read when: a list for each piece, or one for `media`. */
      marks?: SpeakMark[][]
      chars?: number
      totalChars?: number
      truncated?: boolean
    }
  | {
      /** A long message read in pieces: every piece so far, in order (never empty); more are coming. */
      state: 'partial'
      parts: AttachmentRefT[]
      marks?: SpeakMark[][]
      waitS?: number
      chars?: number
      totalChars?: number
      truncated?: boolean
    }
  | { state: 'working'; waitS?: number; chars?: number; totalChars?: number; truncated?: boolean }
  | { state: 'failed'; reason: string; message: string }

export interface SpeakClient {
  /**
   * `speak.request` -> `speak.result`: asks the Mac to read one of its stored agent messages aloud. `fresh` is true on the first
   * ask of a tap (a remembered failure is forgotten, so Retry really retries) and false on the follow-up asks. Rejects with
   * `TalosClientError` (`mac_offline`, `rate_limited`, `device_not_pinned`, ...).
   */
  request(args: { messageId: string; threadId: string; fresh: boolean }): Promise<SpeakAnswer>
}

/** What the Mac answered to one `fs.list`: folder names only (src/folders in the bridge). */
export type FolderListing = {
  /** The owner's home on the Mac, absolute. The app shows paths under it as ~/… . */
  home: string
  /** The main agent folder, when the Mac knows it. */
  agentDir?: string
  /** This Mac copies files into a new project's folder (said only when no path was asked). */
  bringsFiles?: boolean
  /** The folder listed, absolute (absent when the ask had no path). */
  path?: string
  parent: string | null
  entries: string[]
  /** Folders past the cap that were not sent. */
  more: number
}

export interface FolderClient {
  /**
   * `fs.list` -> `fs.listing`. `path: null` only asks where home and the agent folder are. Rejects with `TalosClientError`
   * (`bad_frame` with the Mac's one fixed sentence for a folder it will not open, `mac_offline`, `rate_limited`).
   */
  list(path: string | null, hidden: boolean): Promise<FolderListing>
}

/** One folder of a thread's folder, as the Files pane shows it (src/files in the bridge). Paths are relative to the thread's folder. */
export type FilesListing = {
  threadId: string
  /** The thread's folder on the Mac, absolute, for display (the app shows it as ~/…). */
  root: string
  /** The folder listed: '' is the thread's folder itself. */
  path: string
  /** Folders first, then files, by name. */
  entries: Array<{ name: string; kind: 'dir' | 'file'; size?: number }>
  /** Entries past the cap that were not sent. */
  more: number
  /** A very large folder: only part of it was looked at (`more` does not count the rest). */
  partial?: boolean
}

/** One file of a thread's folder: text (a chunk of it), an image (an attachment to load), or something the pane cannot show. */
export type FilesFile = {
  readOnly?: boolean
  history?: DocumentHistoryT
  threadId: string
  path: string
  kind: 'text' | 'image' | 'pdf' | 'office' | 'zip' | 'binary'
  size: number
  mtime: string
  text?: string
  offset?: number
  /** Where the next chunk starts; null at the end. */
  nextOffset: number | null
  /** The Mac stopped at its cap: the rest of the file is not shown. */
  truncated: boolean
  media?: AttachmentRefT
  /** A ZIP's files and folders, and how many more it holds that are not listed. */
  entries?: FilesZipEntryT[]
  more?: number
  /** Why it is not shown (too big, not text). */
  message?: string
}

export interface FilesClient {
  version?(target: DocumentTarget, version: DocumentVersion): Promise<string>
  edit?(target: DocumentTarget, baseSha: string, text: string): Promise<void>
  /** `files.list` -> `files.listing`. Rejects with `TalosClientError` (`bad_frame` with the Mac's sentence, `mac_offline`, ...). */
  list(threadId: string, path: string): Promise<FilesListing>
  /** `files.read` -> `files.file`, from `offset` (0 = start). */
  read(threadId: string, path: string, offset: number): Promise<FilesFile>
  /**
   * `files.put` -> `files.put_result`: puts uploaded media in the folder `dir` of the thread's folder under `name`. Resolves
   * with the name it got (another when that was taken). Absent on a client that cannot ask the Mac to.
   */
  put?(threadId: string, dir: string, name: string, media: AttachmentRefT): Promise<{ name: string; size: number }>
  /**
   * `files.folder` -> `files.folder_result`: counts a folder dropped in the Mac app, or copies it into a new folder in the thread's
   * folder; `name` is the one the copy got. A copy that comes back not `copied` found another folder than was counted: ask again. `place`: where the counted folder is. Absent on a client that cannot ask the Mac to.
   */
  folder?(
    threadId: string,
    op: 'count' | 'copy',
    drop: string,
  ): Promise<{ copied: boolean; name: string; place: string; files: number; leftOut: number }>
  /**
   * `files.sent` -> `files.sent_list`: the files sent in Talos, newest first (frames-files-sent.ts). Asked again each time the
   * sheet opens, never kept. Absent on a client that cannot ask the Mac.
   */
  sent?(args: { filters: FilesSentFiltersT; cursor: string | null; limit: number }): Promise<FilesSentPage>
}

/** One page of sent files, as checked by the app (rows that don't fit, or name a thread it doesn't know, are dropped). */
export type FilesSentPage = { files: SentFileT[]; nextCursor: string | null; days: number }

/** The thread's AGENTS.md as the Mac has it (`agents_md.file`). */
export type AgentsMdFile = {
  threadId: string
  exists: boolean
  /** The sha256 of the file (null: none, or too large): what a save says it was loaded from. */
  sha: string | null
  text?: string
  tooLarge: boolean
  /** The change since the last save made in Settings, when the file was changed elsewhere (a unified diff). */
  outsideDiff?: string
  saved: boolean
}

/** What the Mac answered to one `voice.local`: the state of "Voice on this Mac (free, private)". An unknown phase or `using` from a newer Mac is shown as is. */
export type VoiceLocalStatus = {
  phase: string
  step?: string
  percent?: number
  engine: 'auto' | 'local' | 'openai'
  voice: string
  /** What read aloud uses right now: 'local' (the downloaded voice), 'say' (the macOS voice) or 'command' (the owner's own). */
  using: string
  /** The owner has a voice command of their own (an OpenAI key script). */
  hasCommand: boolean
  needMb: number
  freeMb: number
  message?: string
  /** For a sample: the audio. */
  media?: AttachmentRefT
}
export interface VoiceLocalClient {
  /** `voice.local` -> `voice.local_result`. All reject with `TalosClientError` (`mac_offline`, `bad_frame`, ...). */
  status(): Promise<VoiceLocalStatus>
  /** Starts the one-time download; answers at once, poll `status` for progress. */
  install(): Promise<VoiceLocalStatus>
  remove(): Promise<VoiceLocalStatus>
  /** A few words in `voice` (the downloaded voice when there, else the macOS voice): `media` is the audio. */
  sample(voice: string): Promise<VoiceLocalStatus>
  set(pick: { engine?: 'auto' | 'local' | 'openai'; voice?: string }): Promise<VoiceLocalStatus>
}

/** The thread's instructions in its settings. Both reject with `TalosClientError` (the Mac's sentence, `mac_offline`, ...). */
/** Which folders Memory's Notes show (`memory.folders` / `memory.roots_set` -> `memory.folders_result`). */
export type MemoryFolders = {
  folders: Array<{ name: string; notes: number }>
  chosen: string[]
  /** Memory browsing is on at the Mac. */
  enabled: boolean
  /** The Mac's list of notes to bring up; absent when none is expected, or from an older Mac. */
  index?: MemoryIndexInfoT
  overnight?: OvernightNotesT
  /** Answers a save that was written. */
  saved: boolean
  /** The Mac's plain line when it could not list or save. */
  error?: string
}
/** The tools the owner added from the app (`mcp_added.request` -> `mcp_added.result`). Every call rejects with `TalosClientError` when the Mac did not answer. */
export type McpAddedAnswer = {
  servers: McpAddedRowT[]
  /** With `candidates()`: what Claude's own setup has. */
  candidates?: McpAddedCandidateT[]
  /** How many of those Talos cannot add. */
  leftOut?: number
  /** The Mac's plain line when it refused or could not read; then nothing changed. */
  error?: string
}
export interface McpAddedClient {
  list(): Promise<McpAddedAnswer>
  add(server: McpAddedServerT): Promise<McpAddedAnswer>
  remove(name: string): Promise<McpAddedAnswer>
  /** A read-only look at Claude's own setup: each tool's name, kind and shown address, and the names of the values to type again. */
  candidates(): Promise<McpAddedAnswer>
  /** Adds the tool of that name from Claude's own setup: only the name, the values typed again and a typed client secret are sent; the Mac copies the rest itself. */
  importTool(name: string, values?: Record<string, string>, clientSecret?: string): Promise<McpAddedAnswer>
}
/** Messages the agent has not read yet, as the Mac has them. `outcome`: a change that was made, or why it was not. */
export type WaitingAnswer = {
  items: Array<{ messageId: string; editable: boolean }>
  outcome?: 'done' | 'taken' | 'gone'
}
export interface WaitingClient {
  /** `waiting.request` -> `waiting.result`. All reject with `TalosClientError` (`mac_offline`, or the Mac's own sentence). */
  list(threadId: string): Promise<WaitingAnswer>
  withdraw(threadId: string, messageId: string): Promise<WaitingAnswer>
  /** New words for the message; its files and what it replies to stay. */
  replace(threadId: string, messageId: string, text: string): Promise<WaitingAnswer>
}
/** The lists the agent made (`widget.request` -> `widget.result`). Both reject with `TalosClientError`; null: the agent deleted it. */
export interface WidgetsClient {
  read(id: string): Promise<WidgetT | null>
  /** The list as the Mac has it after these ticks. */
  tick(id: string, ticks: readonly WidgetTickT[]): Promise<WidgetT | null>
}
export interface MemoryFoldersClient {
  setOvernight?(enabled: boolean, etag: string): Promise<OvernightNotesT>
  list(): Promise<MemoryFolders>
  /** Notes shows exactly these (names from the last list); none turns Notes off. Rejects `mac_offline` when not saved. */
  set(names: readonly string[]): Promise<MemoryFolders>
}

/** What the Mac answered to one `agent.signin` (Settings, Other agents). A phase of a newer Mac is shown as nothing more than its buttons. */
export type AgentSignInStatus = {
  phase: string
  /** What the Mac still has to fetch, and how much of it is there. */
  fetchMb?: number
  doneMb?: number
  url?: string
  code?: string
  /** There was a link or a code, but this device knows the Mac's key and the Mac did not sign it: neither is here. */
  unproven?: true
  message?: string
}
export interface AgentSignInClient {
  /** `agent.signin` -> `agent.signin_result`. All reject with `TalosClientError` (`mac_offline`, `bad_frame`, ...). */
  status(agent: string): Promise<AgentSignInStatus>
  /** Answers at once; ask `status` for the rest. `here`: the page opens in the browser of the Mac itself. */
  start(agent: string, here: boolean): Promise<AgentSignInStatus>
  /** The code the agent's page gave the owner to bring back. */
  code(agent: string, code: string): Promise<AgentSignInStatus>
  cancel(agent: string): Promise<AgentSignInStatus>
  signOut(agent: string): Promise<AgentSignInStatus>
}

/** What the Mac says about Nyx (`nyx.read` -> `nyx.read_result`, frames-nyx-read.ts). The Mac holds the sign-in; this only asks. */
export type NyxReadResult = {
  state: 'ok' | 'signed_in' | 'signed_out' | 'expired' | 'timeout' | 'unavailable' | 'gone'
  /** Where the owner signs in, for `signIn`. */
  url?: string
  items?: NyxHit[]
  page?: NyxHit & { body: string; source: string | null; version: number }
  /** The answer to `agents`, `agentAdd` and `agentRemove`. A `state` this app does not know reads as unavailable. */
  agents?: NyxAgentRow[]
}
export type NyxAgentRow = { id: string; state: string; tools?: string[]; why?: string }
export type NyxHit = {
  id: string
  title: string
  scope: 'mine' | 'team' | 'company'
  team_name: string | null
  citation: string
  snippet?: string
}
/** Each call rejects with `TalosClientError` (`mac_offline`, ...) when the Mac cannot be asked at all. */
export interface NyxReadClient {
  status(): Promise<NyxReadResult>
  signIn(): Promise<NyxReadResult>
  search(q: string): Promise<NyxReadResult>
  /** Always a live open at Nyx, so a page that stopped being visible says so. */
  open(pageId: string): Promise<NyxReadResult>
  signOut(): Promise<NyxReadResult>
  /** Add Nyx to agents (the Mac must list `nyx-agents/1`): every agent's row; add and remove carry the address the owner sees. */
  agents(): Promise<NyxReadResult>
  agentAdd(agent: string, nyxUrl: string): Promise<NyxReadResult>
  agentRemove(agent: string, nyxUrl: string): Promise<NyxReadResult>
}

export interface AgentsMdClient {
  /** `agents_md.read` -> `agents_md.file`. */
  read(threadId: string): Promise<AgentsMdFile>
  /** `agents_md.write` -> `agents_md.file`: saves `text` over the file loaded as `baseSha` (null: there was none). */
  write(threadId: string, text: string, baseSha: string | null): Promise<AgentsMdFile>
}

/** What the Mac knows for a bug report (`bug.context` -> `bug.context_result`): its own versions, the errors it filed, the cleaned log. */
export type BugContext = {
  bridgeVersion: string
  claudeCode: string | null
  recentErrors: string[]
  logs: string
}

/** The bug reporter's calls. Both reject with `TalosClientError` (`mac_offline`, `rate_limited`, `internal`). */
export interface BugReportClient {
  /** The Mac's side of a report. Rejects when the Mac is away or too old to answer; the report is still sendable without it. */
  context(lines: number): Promise<BugContext>
  /** Signs the report with this device's key and posts it to the relay. Resolves with the report's id. */
  send(
    report: BugReportBodyT,
    picture: { type: 'image/png' | 'image/jpeg'; bytes: Uint8Array },
  ): Promise<{ id: string }>
  /** Where a report goes after the relay keeps it (the relay's answer, never an address). Rejects when it cannot be had. */
  destination(): Promise<BugReportDestinationT>
}

export type FeatureState = 'on' | 'needs_mac' | 'off'

/** Features the relay itself provides: usable with the Mac offline. */
export const RELAY_FEATURES: readonly string[] = [HEALTH_FEATURE, SHARE_FEATURE, REWIND_FEATURE, MAIN_TAKE_FEATURE]

/**
 * Relay features ('health/1', 'share/1'): 'on' when the relay lists them, whatever the bridge does.
 * Bridge features ('search/1', 'memory/1', 'driving/1'): 'on' when the bridge is online and lists them, 'needs_mac' when
 * it is offline but the last-known list (with `features_at`) has them, else 'off'.
 */
export function featureState(
  presence: Pick<PresenceT, 'bridge_online' | 'features' | 'features_at'>,
  relayFeatures: readonly string[],
  name: string,
): FeatureState {
  if (RELAY_FEATURES.includes(name)) return relayFeatures.includes(name) ? 'on' : 'off'
  const listed = presence.features?.includes(name) ?? false
  if (!listed) return 'off'
  if (presence.bridge_online) return 'on'
  return presence.features_at ? 'needs_mac' : 'off'
}

export function useFeature(name: string): FeatureState {
  const presence = useTalos((s) => s.presence)
  const relay = useTalos((s) => s.relayFeatures)
  return featureState(presence, relay, name)
}
