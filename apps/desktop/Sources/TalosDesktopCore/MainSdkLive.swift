import Foundation

/// Whether the bridge's SDK host still runs Main's child, read from its file `<talos home>/run/main-sdk-live`: JSON `{pid, at}`, plus `session`, then `epoch` and `busy` (`up`, below) as the host proceeds (`at`: wall-clock
/// milliseconds), rewritten every 30 s while the SDK Main's child lives and removed after it exits. The app waits on it before any pane starts.
public enum MainSdkLive {
  public static let file = "run/main-sdk-live"
  /// A file older than this is stale: the pid decides, and a rewrite is waited for (`waitForRewriteSeconds`).
  public static let staleMs: Double = 90_000
  /// How far ahead of our clock `at` may be: more is not a clock difference, and a stamp from the future proves nothing.
  public static let futureSlackMs: Double = 5_000

  /// How long the app waits for a rewrite of a stale file whose pid is alive, on its own monotonic clock. The bridge rewrites every 30 s, so a Mac
  /// that slept (the wall clock jumps, the file looks old) gets a fresh file soon after it wakes; only a file nothing rewrites for this long is a
  /// reused pid.
  public static let waitForRewriteSeconds: Double = 120

  /// One look at the file.
  public struct Look: Equatable, Sendable {
    /// The SDK Main counts as running.
    public var running: Bool
    /// When (the app's monotonic seconds) the file was first seen stale with a live pid; nil while it is fresh or gone. Hand it back in on the next look.
    public var staleSince: Double?
    /// The `at` stamp `staleSince` belongs to. Hand it back in with `staleSince`: a different stamp (the bridge wrote again, then went stale
    /// again, say after a later sleep) starts a new wait, so an old wait's start never makes a live SDK Main read as gone.
    public var staleAt: Double?
    /// `at` is more than `futureSlackMs` ahead: not trusted, so the pid decides. The caller audits it once.
    public var future: Bool
    /// The SDK Main's child passed init and the account check, not only the bridge's launch claim: the file is `running` AND carries a non-empty
    /// string `epoch`. The bridge (apps/bridge/src/supervisor/main-sdk.ts) writes `{pid, at}` with its own pid while it claims the launch, then
    /// `{pid, at, session}` at the spawn, and adds `epoch` and `busy` only once its state is running.
    public var up: Bool = false
    public var busy = false
    public var backgroundStartedAt: Date?
    public init(running: Bool, staleSince: Double?, staleAt: Double?, future: Bool, up: Bool = false) {
      self.running = running
      self.staleSince = staleSince
      self.staleAt = staleAt
      self.future = future
      self.up = up
    }
  }

  /// The rule, pure: no file, bad JSON or a dead pid is gone at once. A live pid with a fresh `at` (under `staleMs`, at most `futureSlackMs` ahead)
  /// is running. A live pid with a stale `at` is running until it has been seen stale for `waitForRewriteSeconds` on `monoNow`'s clock (`staleSince`,
  /// nil on the first look). A future `at` is running while the pid lives.
  public static func look(
    _ data: Data?, nowMs: Double, staleSince: Double?, staleAt: Double? = nil, monoNow: Double,
    alive: (Int32) -> Bool = { kill($0, 0) == 0 }
  ) -> Look {
    var l = rule(data, nowMs: nowMs, staleSince: staleSince, staleAt: staleAt, monoNow: monoNow, alive: alive)
    if l.running, let root = (try? JSONSerialization.jsonObject(with: data ?? Data())) as? [String: Any], let epoch = root["epoch"] as? String, !epoch.isEmpty {
      l.up = true
      l.busy = root["busy"] as? Bool == true
      if !l.future, (number(root["tasks"]) ?? 0) > 0, let start = number(root["taskStartedAt"]) {
        l.backgroundStartedAt = Date(timeIntervalSince1970: start / 1000)
      }
    }
    return l
  }

  private static func rule(
    _ data: Data?, nowMs: Double, staleSince: Double?, staleAt: Double?, monoNow: Double, alive: (Int32) -> Bool
  ) -> Look {
    let gone = Look(running: false, staleSince: nil, staleAt: nil, future: false)
    guard let data, let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let pid = number(root["pid"]), let at = number(root["at"]),
      pid > 0, pid <= Double(Int32.max), pid == pid.rounded(), alive(Int32(pid))
    else { return gone }
    let age = nowMs - at
    if age < -futureSlackMs { return Look(running: true, staleSince: nil, staleAt: nil, future: true) }
    if age < staleMs { return Look(running: true, staleSince: nil, staleAt: nil, future: false) }
    // the wait belongs to this stamp only: another stamp starts it over
    let kept = staleAt == at ? staleSince : nil
    let since = kept.map { $0 <= monoNow ? $0 : monoNow } ?? monoNow
    return Look(running: monoNow - since < waitForRewriteSeconds, staleSince: since, staleAt: at, future: false)
  }

  /// The host says Main is in the middle of a turn (`busy` in the file, written once the state is running). False when it cannot tell.
  public static func busy(_ data: Data?) -> Bool {
    guard let data, let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let b = root["busy"] as? Bool else { return false }
    return b
  }

  /// The mode the running SDK Main works in, and whether a card in the chat set it (the bridge switches the running agent, without a
  /// restart, and `desktop.json` keeps the old one).
  public struct Mode: Equatable, Sendable {
    public var mode: PermissionMode
    public var fromChat: Bool
    public init(mode: PermissionMode, fromChat: Bool) {
      self.mode = mode
      self.fromChat = fromChat
    }
  }

  /// Where the bridge remembers the mode a card in the chat set (apps/bridge/src/supervisor/main-permission-state.ts).
  public static let fromChatFile = "sdk-host-requests/.main-permission-state"

  /// What Claude itself reports (`workers/_main/live.json`), else, before its first turn, the flag its process was started with. nil: no SDK
  /// Main past its start-up, or a mode that is not one of the three.
  public static func mode(talosHome: String, args: ((Int32) -> [String]?)? = nil) -> Mode? {
    let data = FileManager.default.contents(atPath: talosHome + "/" + file)
    // before `epoch` the file names the bridge that claims the launch, not Main
    guard let root = object(data), let epoch = root["epoch"] as? String, !epoch.isEmpty, let pid = pid(data),
      let argv = args.map({ $0(pid) }) ?? ProcessInspect.procArgs(pid)?.argv
    else { return nil }
    // the allow flag only makes Bypass possible: the mode flag beside it says what runs
    let started = PermissionModeSetting.read(argv.dropFirst().filter { $0 != PermissionModeSetting.allowFlag })
    let record = object(FileManager.default.contents(atPath: talosHome + "/workers/_main/live.json"))
    let reported = number(record?["child"]) == Double(pid) ? record?["reportedMode"] as? String : nil
    guard case .mode(let m) = reported.map({ PermissionModeSetting.read([PermissionModeSetting.modeFlag, $0]) }) ?? started else { return nil }
    // the bridge remembers the card's choice for this conversation, and starts the agent with it again (its flag then says the same)
    let chat = object(FileManager.default.contents(atPath: talosHome + "/" + fromChatFile))
    let same = (chat?["mode"] as? String).map { PermissionModeSetting.read([PermissionModeSetting.modeFlag, $0]) == .mode(m) } ?? false
    guard same, let session = root["session"] as? String else { return Mode(mode: m, fromChat: false) }
    return Mode(mode: m, fromChat: chat?["session"] as? String == session)
  }

  private static func object(_ data: Data?) -> [String: Any]? { data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any] }

  /// The pid the file names (the SDK Main's child); nil when unreadable.
  public static func pid(_ data: Data?) -> Int32? {
    guard let data, let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let n = number(root["pid"]),
      n > 0, n <= Double(Int32.max), n == n.rounded()
    else { return nil }
    return Int32(n)
  }

  /// True while the SDK Main is still running, on a first look (nothing seen stale before).
  public static func running(_ data: Data?, nowMs: Double, alive: (Int32) -> Bool = { kill($0, 0) == 0 }) -> Bool {
    look(data, nowMs: nowMs, staleSince: nil, monoNow: 0, alive: alive).running
  }

  private static func number(_ v: Any?) -> Double? {
    guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return nil }
    return n.doubleValue
  }

  /// The same from the talos home.
  public static func idle(talosHome: String, nowMs: Double, alive: (Int32) -> Bool = { kill($0, 0) == 0 }) -> Bool {
    !running(FileManager.default.contents(atPath: talosHome + "/" + file), nowMs: nowMs, alive: alive)
  }
}
