import Foundation

/// `relay.trouble` in `status.json`: why the bridge can't reach the Talos server and what the owner can do, in the bridge's own fixed
/// sentences (apps/bridge/src/relay-reachability.ts).
public struct RelayTrouble: Equatable, Sendable {
  public var reason: String
  public var fix: String
  /// The company's network says no (the bridge's `network_blocks`): nothing that a few minutes change.
  public var networkBlocks = false

  public init(reason: String, fix: String, networkBlocks: Bool = false) {
    self.reason = reason
    self.fix = fix
    self.networkBlocks = networkBlocks
  }

  /// What the page says about it, when there is a request for the company's IT team.
  public func networkAsk(host: String?) -> NetworkAsk? { JoinCopy.forIT(fix, host: host).map { NetworkAsk(reason: reason, ask: $0) } }

  /// nil from an older bridge, and for anything that is not two short single lines: the menu then says only that it can't reach the server.
  static func decode(_ raw: Any?) -> RelayTrouble? {
    guard let o = raw as? [String: Any], let reason = line(o["reason"]), let fix = line(o["fix"]) else { return nil }
    return RelayTrouble(reason: reason, fix: fix, networkBlocks: o["cause"] as? String == "network_blocks")
  }

  private static func line(_ raw: Any?) -> String? {
    guard let s = raw as? String, !s.isEmpty, s.count <= 200,
      !s.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) })
    else { return nil }
    return s
  }
}

/// Why the company's network keeps this Mac off the server, and the request for its IT team (`network` in `mac_agent_now`).
public struct NetworkAsk: Equatable, Sendable {
  public var reason: String
  public var ask: String
}

/// `$TALOS_APP_HOME/status.json`, written by the live bridge (DESKTOP-SPEC 6.2). Content-free by design: pid, mode and
/// relay connection, never message text, ids of content or tokens. The bridge half (the writer) lands after WP-V6; until
/// the file exists every reader treats it as "unknown", not "down".
public struct BridgeStatus: Equatable, Sendable {
  public enum Mode: String, Sendable { case live, headless, superseded }
  public var pid: Int32
  public var mode: Mode
  public var relayConnected: Bool
  public var lastCloseCode: Int?
  public var queueDepth: Int
  public var workPending = false
  public var permissionRelay: Bool
  public var updatedAt: Date
  /// `unseen_oldest_at`: when the session was first told about an owner message with no tool call from it since; nil for none,
  /// and for an older bridge that never writes it (which says nothing).
  public var unseenOldestAt: Date? = nil
  /// `governor`: the usage governor now (`ok`, `paused`, `park_all`, `off`, `unknown`), which the restart-on-update queue holds on. nil
  /// from a bridge that predates it or wrote null; a value this build does not know reads as `unknown`.
  public var governor: String? = nil
  /// `bridge_commit`: the commit the running bridge started from (D61); nil when it cannot tell.
  public var bridgeCommit: String? = nil
  /// `last_owner_at`: when the owner's newest message arrived (as the bridge got it); nil for none, or from an older bridge. Only a
  /// change is read (the app updater's postponement), never the time against this Mac's clock.
  public var lastOwnerAt: String? = nil
  /// `main_resend`: this bridge answers the Mac's `main-resend.json` request (`MainWatch`'s unstick). false from an older bridge: the Mac
  /// then presses nothing, since it could not send the message again.
  public var mainResend: Bool = false
  /// `last_stop_at`: when the owner last stopped the agent from the app (a stop the mod carried out); nil for none, or from an older
  /// bridge. The missed-turn watch never re-sends a message the owner stopped after it was delivered.
  public var lastStopAt: Date? = nil
  /// `started_at`: when this bridge process started; nil when unreadable.
  public var startedAt: Date? = nil
  /// `relay.trouble`: why the relay is out of reach; nil while connected, while not known yet, and from an older bridge.
  public var relayTrouble: RelayTrouble? = nil
  public var relayCause: String? = nil
  public static let governorStates: Set<String> = ["ok", "paused", "park_all", "off", "unknown"]

  /// Strict about shape, tolerant of extra fields. A torn or half-written file (invalid JSON) is nil, never a guess.
  public static func decode(_ data: Data) -> BridgeStatus? {
    guard let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], JSONValue.int(o["v"]) == 1,
      let pid = JSONValue.int(o["pid"]), pid > 0, pid < Int(Int32.max), let m = o["mode"] as? String,
      let mode = Mode(rawValue: m), let relay = o["relay"] as? [String: Any],
      let connected = JSONValue.bool(relay["connected"]), let ua = o["updated_at"] as? String,
      let when = isoDate(ua)
    else { return nil }
    var status = BridgeStatus(
      pid: Int32(pid), mode: mode, relayConnected: connected,
      lastCloseCode: JSONValue.int(relay["last_close_code"]), queueDepth: JSONValue.int(o["queue_depth"]) ?? 0,
      permissionRelay: JSONValue.bool(o["permission_relay"]) ?? false, updatedAt: when,
      unseenOldestAt: (o["unseen_oldest_at"] as? String).flatMap(isoDate),
      governor: (o["governor"] as? String).map { governorStates.contains($0) ? $0 : "unknown" },
      bridgeCommit: (o["bridge_commit"] as? String).flatMap { c in
        c.count <= 64 && c.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) && $0.isASCII }) ? c : nil },
      lastOwnerAt: (o["last_owner_at"] as? String).flatMap { isoDate($0) == nil || $0.count > 64 ? nil : $0 },
      startedAt: (o["started_at"] as? String).flatMap(isoDate))
    status.workPending = JSONValue.bool(o["work_pending"]) == true
    status.mainResend = JSONValue.bool(o["main_resend"]) == true
    status.lastStopAt = (o["last_stop_at"] as? String).flatMap(isoDate)
    status.relayTrouble = RelayTrouble.decode(relay["trouble"])
    status.relayCause = (relay["trouble"] as? [String: Any])?["cause"] as? String
    return status
  }

  static func isoDate(_ s: String) -> Date? { ISOTime.date(s) }

  public enum Health: Equatable, Sendable {
    case healthy
    /// updated_at older than 45 s while the pid is alive.
    case stale
    /// The pid isn't alive: a dead bridge leaves a fresh-looking file, so the pid check comes first.
    case dead
    case superseded
    case headless
    case relayDown
  }

  /// Healthy = `updated_at` < 45 s old, pid alive, `mode: live`, `relay.connected` (6.2). A dead pid beats a fresh file.
  public func health(now: Date, pidAlive: (Int32) -> Bool) -> Health {
    guard pidAlive(pid) else { return .dead }
    if mode == .superseded { return .superseded }
    // Fresh means strictly under 45 s old; a stamp from the future is not fresh either (a skewed or forged file).
    let age = now.timeIntervalSince(updatedAt)
    if age >= 45 || age < -5 { return .stale }
    if mode == .headless { return .headless }
    return relayConnected ? .healthy : .relayDown
  }
}

extension BridgeStatus {
  /// A pid that answers a null signal, or that exists and is another user's (EPERM): the one meaning of "alive" the menu and setup share.
  public static func processAlive(_ pid: Int32) -> Bool { kill(pid, 0) == 0 || errno == EPERM }

  /// The one way `status.json` is read for health: nil when it cannot be read (no file, torn, unknown shape), else the bridge's health now.
  /// `notBefore`: a status whose `started_at` is earlier belongs to a bridge from before this start, and reads as `.stale`.
  public static func readHealth(_ data: Data?, now: Date, notBefore: Date? = nil, pidAlive: (Int32) -> Bool = processAlive) -> Health? {
    guard let data, let status = decode(data) else { return nil }
    if let notBefore, let began = status.startedAt, began < notBefore { return .stale }
    return status.health(now: now, pidAlive: pidAlive)
  }
}

/// `status.json` as it was decoded last. The bridge writes it every 15 s and the app reads it every second: the same bytes are not decoded
/// again. How old the status is and whether its process lives is for the reader to judge, each time.
public struct BridgeStatusMemo {
  private var bytes: Data?
  private var status: BridgeStatus?

  public init() {}

  public mutating func decode(_ data: Data?) -> BridgeStatus? {
    if data != bytes { (bytes, status) = (data, data.flatMap(BridgeStatus.decode)) }
    return status
  }
}

/// `GET <relay>/healthz` → `{ok: true}` (60 s poll).
public enum RelayHealth {
  public static func ok(status: Int, body: Data) -> Bool {
    guard status == 200, let o = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else { return false }
    return JSONValue.bool(o["ok"]) == true
  }
}
