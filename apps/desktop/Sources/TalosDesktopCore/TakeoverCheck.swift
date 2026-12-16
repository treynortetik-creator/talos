import Foundation

/// Single instance, takeover-safe (DESKTOP-SPEC 4.2, review E1). The Telegram plugin and the talos-app bridge each SIGTERM
/// the previous holder when they start, so a second session doesn't fail: it silently deafens the first. Before any start
/// the supervisor refuses if another session holds either one, in any folder. A pure function over read-only snapshots.
public enum TakeoverCheck {
  /// `apps/bridge/src/lifecycle.ts` `BRIDGE_ENTRY`.
  public static let bridgeEntry = "apps/bridge/src/server.ts"
  public static let telegramEntry = "server.ts"
  /// A `bot.pid` holder that started this long after the file was written can't have written it (a recycled pid).
  public static let recycledSlackSeconds: Double = 2

  public struct BotPid: Equatable, Sendable {
    public var pid: Int32
    /// mtime of `bot.pid`, seconds since 1970.
    public var fileModifiedAt: Double
    public var holder: ProcessSnapshot?
    public init(pid: Int32, fileModifiedAt: Double, holder: ProcessSnapshot?) {
      self.pid = pid
      self.fileModifiedAt = fileModifiedAt
      self.holder = holder
    }
  }

  /// `$TALOS_APP_HOME/bridge.pid` (lifecycle.ts `PidRecord`).
  public struct BridgePidRecord: Codable, Equatable, Sendable {
    public var pid: Int32
    /// ps's local-time text (what an app of the build before #1776 compares byte for byte).
    public var startedAt: String
    /// The same start as `utc:<epoch ms>` (#1776); a record from an older bridge has none.
    public var startedUtc: String?
    public var instance: String?
    enum CodingKeys: String, CodingKey {
      case pid, instance
      case startedAt = "started_at"
      case startedUtc = "started_utc"
    }
    public init(pid: Int32, startedAt: String, startedUtc: String? = nil, instance: String?) {
      self.pid = pid
      self.startedAt = startedAt
      self.startedUtc = startedUtc
      self.instance = instance
    }

    /// The start to compare: the zone-free token when the bridge wrote one, else the local text.
    public var start: String { startedUtc ?? startedAt }
  }

  public struct BridgePid: Equatable, Sendable {
    public var record: BridgePidRecord
    public var ps: PsInfo?
    public var holder: ProcessSnapshot?
    public init(record: BridgePidRecord, ps: PsInfo?, holder: ProcessSnapshot?) {
      self.record = record
      self.ps = ps
      self.holder = holder
    }
  }

  public struct Inputs: Equatable, Sendable {
    /// Process groups that are ours: the current child, the just-exited child, Option C's worker panes.
    public var ourPgids: Set<Int32>
    public var botPid: BotPid?
    public var bridgePid: BridgePid?
    /// nil when `claude agents --json` couldn't be read (checks 1 and 2 still run).
    public var agents: [AgentEntry]?
    /// Snapshots by pid: agents entries' argv, and the group leaders named in blockers (for the folder).
    public var processes: [Int32: ProcessSnapshot]
    /// Claudes that run in the agent folder (or in a terminal session Talos would not attach to) and are not Talos's own: `FolderAgents.find`.
    public var folderAgents: [FolderAgent]
    /// The process table (or the terminal servers' panes) could not be read: nobody is not known to be there.
    public var folderAgentsUnknown: Bool
    /// Blockers Talos already knows (an earlier session at its own socket that it refused to attach to).
    public var known: [Blocker]

    public init(
      ourPgids: Set<Int32>, botPid: BotPid?, bridgePid: BridgePid?, agents: [AgentEntry]?,
      processes: [Int32: ProcessSnapshot], folderAgents: [FolderAgent] = [], folderAgentsUnknown: Bool = false, known: [Blocker] = []
    ) {
      self.known = known
      self.folderAgents = folderAgents
      self.folderAgentsUnknown = folderAgentsUnknown
      self.ourPgids = ourPgids
      self.botPid = botPid
      self.bridgePid = bridgePid
      self.agents = agents
      self.processes = processes
    }
  }

  public enum Resource: String, Equatable, Sendable {
    case telegram = "Telegram"
    case bridge = "the Talos bridge"
    case channels = "channels"
    /// A claude already running in this agent folder: two agents in one folder.
    case folderAgent = "this folder"
    /// A session at Talos's own terminal socket with no launch marker (or in another folder): most likely an earlier Talos session.
    case strangeSession = "an old terminal session"
    /// The look for another agent in this folder could not be made: Start anyway, never "nobody there".
    case folderUnknown = "the folder check"
  }

  public struct Blocker: Equatable, Sendable {
    public var resource: Resource
    /// The process holding it (the poller, the bridge, or the claude session itself).
    public var holderPid: Int32
    /// The holding session's process group = its claude pid when launched from a shell.
    public var sessionPid: Int32
    public var folder: String?
    /// What the holder is, when it was read (a leftover Telegram connector is a `bun`, not a Claude).
    public var holderCommand: String?
    /// Where an agent in the folder runs, in words ("a background window named ..."), when known.
    public var runsIn: String?
    /// What Stop may signal: the processes that were looked at, with their start times. Stop signals these and nothing found later.
    public var stop: OtherTarget?
    /// Talos stopped this one and it came back.
    public var startedAgain = false

    public init(
      resource: Resource, holderPid: Int32, sessionPid: Int32, folder: String?, holderCommand: String? = nil, runsIn: String? = nil, stop: OtherTarget? = nil
    ) {
      (self.resource, self.holderPid, self.sessionPid, self.folder, self.holderCommand, self.runsIn, self.stop) =
        (resource, holderPid, sessionPid, folder, holderCommand, runsIn, stop)
    }

    /// A Telegram poller whose session cannot be read any more (its group's leader is gone): nothing to name but the poller itself.
    public var isLeftoverTelegram: Bool { resource == .telegram && folder == nil }
    /// What Talos may end for the owner: an old kit's agent in this folder, a leftover Telegram connector. Never a session on Talos's own socket.
    public var isStoppable: Bool { resource == .folderAgent || isLeftoverTelegram }
    var hasOwnSentence: Bool { isStoppable || resource == .folderUnknown || resource == .strangeSession }

    /// The plain sentence the card says for this one, naming the holder by its own pid when that is all there is to name.
    public var message: String {
      switch resource {
      case .folderAgent: return BlockedText.folderAgentLine(runsIn: runsIn, startedAgain: startedAgain)
      case .strangeSession: return BlockedText.strangeSessionLine(folder: folder)
      case .folderUnknown: return BlockedText.folderUnknownLine
      case .telegram where isLeftoverTelegram:
        return BlockedText.telegramHolderLine(pid: holderPid, command: holderCommand)
      default: break
      }
      let f = folder.map { ", folder \($0)" } ?? ""
      return "Another Claude (pid \(sessionPid)\(f)) is already using \(resource.rawValue). Quit it first, or press \u{201C}\(BlockedText.adoptButton)\u{201D} to take it over."
    }
  }

  public static func argvHoldsChannels(_ argv: [String]) -> Bool {
    argv.contains { a in
      a == "--channels" || a.hasPrefix("--channels=")
        || a.split(separator: ",").contains { $0.trimmingCharacters(in: .whitespaces) == "server:talos-app" }
    }
  }

  public static func check(_ i: Inputs) -> [Blocker] {
    var out: [Blocker] = []
    func folder(_ pgid: Int32) -> String? { i.processes[pgid]?.cwd }

    if let b = i.botPid, let h = b.holder, h.pid == b.pid, h.commandLine.contains(telegramEntry),
      h.startTime <= b.fileModifiedAt + recycledSlackSeconds, !i.ourPgids.contains(h.pgid)
    {
      out.append(
        Blocker(
          resource: .telegram, holderPid: h.pid, sessionPid: h.pgid, folder: folder(h.pgid),
          holderCommand: h.argv.first.map { ($0 as NSString).lastPathComponent }, stop: OtherTarget(pid: h.pid, pgid: h.pgid, startTime: h.startTime, mode: .pid)))
    }

    if let b = i.bridgePid, let ps = b.ps, StartToken.same(b.record.start, ps.lstart), ps.command.contains(bridgeEntry),
      let h = b.holder, h.pid == b.record.pid, !i.ourPgids.contains(h.pgid)
    {
      out.append(Blocker(resource: .bridge, holderPid: h.pid, sessionPid: h.pgid, folder: folder(h.pgid)))
    }

    // Check 3 runs only when `claude agents --json` was readable. A nil list (CLI change, timeout) skips it rather
    // than blocking every start; checks 1 and 2 still cover Telegram and the bridge, the two resources that get taken
    // over (D1-REVIEW finding 7: documented choice).
    for e in i.agents ?? [] where e.isInteractive {
      guard let pid = e.pid, !i.ourPgids.contains(pid), let snap = i.processes[pid], !i.ourPgids.contains(snap.pgid),
        argvHoldsChannels(snap.argv)
      else { continue }
      if out.contains(where: { $0.sessionPid == pid }) { continue }
      out.append(Blocker(resource: .channels, holderPid: pid, sessionPid: pid, folder: e.cwd ?? snap.cwd))
    }
    // only a Claude with an old kit's sign is offered for Stop; one without is the owner's own (`alsoOpen`), never a block
    for a in i.folderAgents where a.oldKitSign && !i.ourPgids.contains(a.pgid) && !out.contains(where: { $0.sessionPid == a.pgid }) {
      out.append(
        Blocker(resource: .folderAgent, holderPid: a.pid, sessionPid: a.pgid, folder: a.cwd, runsIn: a.runsIn, stop: a.stop))
    }
    out += i.known
    if i.folderAgentsUnknown { out.append(Blocker(resource: .folderUnknown, holderPid: 0, sessionPid: 0, folder: nil)) }
    return out
  }
}
