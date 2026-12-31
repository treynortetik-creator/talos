import Foundation

/// `auto-update/phone-request.json` in the Talos home: the owner pressed "Update Mac" (or Cancel) on the phone (#1672). The bridge writes it;
/// the folder is closed to sessions, and a request is the owner's only once `RestartProofCheck` verified its `proof`. The version it is
/// for is in what the owner signed, never in the file beside it.
public struct PhoneUpdateRequest: Equatable, Sendable {
  public static let fileName = "phone-request.json"
  public static let maxBytes = AgentRequest.maxBytes
  /// The signed `agent.recover` field that names the version.
  public static let versionField = "update_version"

  public enum Action: String, Equatable, Sendable {
    case update = "update_mac"
    case cancel = "cancel_mac_update"
  }
  public var controlId: String
  public var action: Action
  public var proof: RestartProof

  /// The request at `path`; a link, a big file or anything else is nil.
  public static func read(path: String) -> PhoneUpdateRequest? {
    guard case .data(let d) = SmallFile.read(path: path, maxBytes: maxBytes) else { return nil }
    return parse(d)
  }

  /// Nil for anything that is not exactly a request with a proof.
  public static func parse(_ data: Data) -> PhoneUpdateRequest? {
    guard data.count <= maxBytes, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], JSONValue.int(o["v"]) == 1,
      let action = (o["action"] as? String).flatMap(Action.init(rawValue:)), let id = o["control_id"] as? String, AgentRequest.isValidId(id),
      case .present(let proof) = AgentRequest.proof(o["proof"])
    else { return nil }
    return PhoneUpdateRequest(controlId: id, action: action, proof: proof)
  }

  /// The version the owner signed for. Read it only after the proof verified.
  public var signedVersion: String? {
    ((try? JSONSerialization.jsonObject(with: proof.signed)) as? [String: Any])?[Self.versionField] as? String
  }
}

/// `auto-update/phone-status.json`: what the phone's About page says about this Mac. The bridge copies it into its health report
/// (packages/protocol/src/mac-update.ts has the same words). Never a path or a reason in free text.
public struct PhoneUpdateStatus: Codable, Equatable, Sendable {
  public static let fileName = "phone-status.json"

  public enum State: String, Codable, Sendable {
    case none, ready, waiting, held, updating, failed
    case wentBack = "went_back"
  }
  public enum Outcome: String, Codable, Sendable {
    case taken
    case notReady = "not_ready"
    case failedBefore = "failed_before"
    case alreadyStarted = "already_started"
    case notYours = "not_yours"
    case clock
    case justStarted = "just_started"
  }
  public struct Asked: Codable, Equatable, Sendable {
    public var control_id: String
    public var outcome: Outcome
    public init(control_id: String, outcome: Outcome) {
      self.control_id = control_id
      self.outcome = outcome
    }
  }

  public var v = 1
  /// Unix milliseconds of the writing.
  public var at: Int = 0
  public var installed: String
  public var state: State
  public var version: String?
  /// Only while the agent is back and the Mac is still checking the update.
  public var agent_ready: Bool?
  public var asked: Asked?

  /// How long "went back" is said: a day, so a phone opened later still learns it.
  static let wentBackFor: Double = 24 * 3600

  /// `skipped`: the versions the health check put back, to when (wall seconds). For as long as this Mac skips one (`AutoUpdate.skipped`)
  /// the phone doesn't offer it either: it can only be tried at the Mac. `waiting`: the release that still waits here, whatever the last
  /// try came to: a try that failed with nothing moved is not over. `pending`: the version of an update that is not settled yet (this app
  /// has only just started).
  public static func of(
    _ s: UpdateStatus, installed: String, skipped: [String: Double], now: Double, asked: Asked?, waiting: String? = nil, pending: String? = nil
  ) -> PhoneUpdateStatus {
    var out = PhoneUpdateStatus(installed: installed, state: .none, asked: asked)
    func offered(_ v: String) -> Bool { !AutoUpdate.skipped(skipped, version: v, now: now) }
    switch s {
    case .ready(let v), .waitingForQuiet(let v, _):
      if offered(v) { (out.state, out.version) = (.ready, v) }
    case .waitingForTurn(let v, _, _, _): (out.state, out.version) = (.waiting, v)
    case .postponed(let v, _): (out.state, out.version) = (.held, v)
    case .preparing(let v), .restarting(let v): (out.state, out.version) = (.updating, v)
    case .finishing(let v): (out.state, out.version, out.agent_ready) = (.updating, v, true)
    case .failed:
      if let v = waiting, offered(v) { (out.state, out.version) = (.held, v) } else { out.state = .failed }
    case .idle:
      if let v = pending { (out.state, out.version) = (.updating, v) }
    default: break
    }
    guard out.state == .none || out.state == .failed else { return out }
    let back = skipped.filter { now - $0.value < wentBackFor && ReleaseManifest.compare($0.key, installed) == 1 }
    if let v = back.max(by: { $0.value < $1.value })?.key { (out.state, out.version) = (.wentBack, v) }
    return out
  }
}
