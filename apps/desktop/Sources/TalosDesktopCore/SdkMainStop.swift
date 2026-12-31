import Foundation

/// A start that failed on the SDK, as the supervisor wrote it to `<talos home>/supervisor-status.json`: `phase: stopped`, `stopReason` and an
/// optional `note`, stamped `supervisor.updated`. With Main on the SDK the app's own phase stays idle, so this file is the only place that says
/// the start is over. Pure: the setup's wait and its copied details both read the file through here.
public struct SdkMainStop: Equatable, Sendable {
  public var reason: String
  public var note: String?
  public var stage: String?
  public var updated: Date?
  /// The supervisor's id of the start attempt this stop ended (`startId`): it changes at every launch, which `supervisor.updated` does not (the
  /// supervisor restamps that at every republish of the same status). nil from a supervisor that does not write it.
  public var startId: String?
  public var sdkRecoveryFailed = false

  /// The supervisor's status file in the Talos home (the helper writes it; OnboardingLive.supervisorStatusFile is this name).
  public static let statusFile = "supervisor-status.json"

  /// Stop reasons that end a start for good: it will not come up by waiting.
  public static let failures: Set<String> = ["start_failed", "crash_loop"]

  /// nil unless the file says stopped with a reason in `reasons`. `notBefore` (a start this app began): a stop written earlier, or one with
  /// no readable time, belongs to an earlier try and is nil. Torn or unknown shapes are nil, never a guess.
  public static func read(
    _ data: Data?, notBefore: Date? = nil, reasons: Set<String> = failures, ignoringStartId: String? = nil
  ) -> SdkMainStop? {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], o["phase"] as? String == "stopped",
      let reason = o["stopReason"] as? String, reasons.contains(reason)
    else { return nil }
    let updated = ((o["supervisor"] as? [String: Any])?["updated"] as? String).flatMap(ISOTime.date)
    // a stop of the start attempt that was already on file when our wait began is an old one, however often it is republished
    let startId = line(o["startId"])
    if let ignoringStartId, startId == ignoringStartId { return nil }
    if let notBefore { guard let updated, updated >= notBefore else { return nil } }
    return SdkMainStop(reason: reason, note: line(o["note"]), stage: line(o["stage"]), updated: updated, startId: startId,
      sdkRecoveryFailed: JSONValue.bool(o["sdkRecoveryFailed"]) == true)
  }

  /// The start attempt of a stop on file (what `read` takes as a stop, whatever its stamp), or nil: what a wait notes when it begins. A status
  /// in any other phase names no old stop: a start still `starting` has not failed yet, and when it ends as `start_failed` that is the news.
  public static func startId(of data: Data?) -> String? {
    read(data)?.startId
  }

  /// Whether the helper's published phase is `stopped` (any reason: the owner's Stop, a failed start, a crash loop). The menu reads Main as not
  /// running then, and Restart starts it. Torn or unknown shapes are false, never a guess.
  public static func helperStopped(_ data: Data?) -> Bool {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return false }
    return o["phase"] as? String == "stopped"
  }

  /// Whether the helper's published phase says Main is not running or starting on the SDK: stopped, blocked, or idle (the helper moved to the app's
  /// pane side after a give-up). A start can be asked of it then. Torn or unknown shapes are false, never a guess.
  public static func helperNotRunning(_ data: Data?) -> Bool {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let phase = o["phase"] as? String else { return false }
    return ["stopped", "blocked", "idle"].contains(phase)
  }

  /// The status carries a pending Claude login (`needsYou` dialog `login`): the sign-in flow owns that stop, so it is never a give-up to fall back from.
  public static func loginPending(_ data: Data?) -> Bool {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let n = o["needsYou"] as? [String: Any] else { return false }
    return n["kind"] as? String == "dialog" && n["dialog"] as? String == "login"
  }

  /// The start stopped because Claude gave no account report (offline, say): not signed out, and no give-up to fall back from either.
  public static func accountUnread(_ data: Data?) -> Bool {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return false }
    return o["accountUnread"] as? Bool == true
  }

  /// The helper says Main is running but not answering (`needsYou: stuck`, Claude reachable): a real stuck, so the menu bar asks for the owner (#1786).
  /// It republishes every few seconds while it holds, so a stamp older than `stuckFreshS` is a helper that died holding it: not now. A stamp
  /// ahead of the clock by no more than that (the clock was set back a little) counts as fresh too. No banner and no terminal ride on this: it only reads a file.
  public static let stuckFreshS: Double = 20
  public static func helperStuck(_ data: Data?, now: Date = Date()) -> Bool {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], o["phase"] as? String == "running",
      (o["needsYou"] as? [String: Any])?["kind"] as? String == "stuck",
      let updated = ((o["supervisor"] as? [String: Any])?["updated"] as? String).flatMap(ISOTime.date)
    else { return false }
    return abs(now.timeIntervalSince(updated)) <= stuckFreshS
  }

  /// Whether the menu bar asks for the owner: the app's own wait, or the helper's stuck, which counts only with Main on the SDK (a pane's
  /// stuck is the app's own supervisor's, already in `own`).
  public static func menuNeedsYou(own: Bool, onSdk: Bool, helperStuck: Bool) -> Bool { own || (onSdk && helperStuck) }

  /// After a sign-in made on this Mac: whether the helper is asked to start Main. Only a Main that stopped at the login question or could
  /// not read the account, and never
  /// over the owner's own Stop (`stopMarker`: the helper's `supervisor-stopped`).
  public static func startsAfterSignIn(status: Data?, stopMarker: Data?) -> Bool {
    (loginPending(status) || accountUnread(status)) && !ownerStopMarker(stopMarker)
  }

  /// The helper's status says the agent's Claude sign-in has to be made again (`claudeSignInNeeded`), which `claude auth status` cannot
  /// say: it answers "signed in" for an expired or revoked token. Absent, torn or unknown shapes are false.
  public static func signInNeeded(_ data: Data?) -> Bool {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return false }
    return o["claudeSignInNeeded"] as? Bool == true
  }

  /// The helper's status says Claude is signed out (`needsYou`: a login dialog, what the bridge's `signin` flag is made from). The setup then
  /// leads to its own sign-in step; the helper's sentence sends the owner to the menu, which the app does not show for this.
  /// It counts for THIS start only when a launch after the start began wrote it (#1432 R1-1): every launch clears `needsYou` and mints a new
  /// `startId`, so the login must carry an id other than the one on file when the start began (`ignoringStartId`), and a stamp not before
  /// `notBefore` (the supervisor restamps `updated` at every republish, so the stamp alone would take an old login for new). No id, or no
  /// readable time when `notBefore` is given: no launch is proven, so it is not this start's.
  public static func signedOut(_ data: Data?, notBefore: Date?, ignoringStartId: String?) -> Bool {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let n = o["needsYou"] as? [String: Any],
      n["kind"] as? String == "dialog", n["dialog"] as? String == "login"
    else { return false }
    guard let startId = line(o["startId"]), startId != ignoringStartId else { return false }
    if let notBefore {
      let updated = ((o["supervisor"] as? [String: Any])?["updated"] as? String).flatMap(ISOTime.date)
      guard let updated, updated >= notBefore else { return false }
    }
    return true
  }

  /// The start attempt on file, in whatever phase (what a start notes when it begins, to tell its own launch from an earlier one).
  public static func anyStartId(of data: Data?) -> String? {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
    return line(o["startId"])
  }

  /// The helper's stop marker (`supervisor-stopped`, Talos home) names the OWNER's stop: the file is there and is not an agent's
  /// (`stopped-by: agent session|terminal`, the helper's own rule, `stopMarkerKind`). The helper refuses the app's start then; this file, not
  /// the helper's sentence, is how the app tells that refusal from a failed send.
  public static let stopMarkerFile = "supervisor-stopped"
  public static func ownerStopMarker(_ data: Data?) -> Bool {
    guard let data else { return false }
    let head = String(decoding: data.prefix(256), as: UTF8.self)
    return !head.split(separator: "\n").contains { $0 == "stopped-by: agent session" || $0 == "stopped-by: agent terminal" }
  }

  /// One short line: the first line of the text, trimmed, at most 200 characters; nil when empty.
  static func line(_ v: Any?) -> String? {
    guard let s = v as? String else { return nil }
    let first = s.split(whereSeparator: \.isNewline).first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
    return first.isEmpty ? nil : String(first.prefix(200))
  }

  /// The sentence on screen. The supervisor's own note (an exit code, a file name) never shows here: it goes into Copy details (`startDetails`).
  /// Only a note about the connection to Claude (an MCP error, a closed connection) has words of its own.
  public var sentence: String {
    if let note {
      let n = note.lowercased()
      if n.contains("mcp error") || n.contains("connection closed") { return OnboardingCopy.startConnectionStopped }
    }
    return reason == "crash_loop" ? OnboardingCopy.startKeptStopping : OnboardingCopy.startDidNotStart
  }
}

/// A start the bridge is holding with a reason that waiting will not change, as the supervisor wrote it to `supervisor-status.json`:
/// `phase: starting` plus a `note`. Today that is the seal (the app's code signature no longer checks out): the bridge refuses every start
/// until the app is put back as it was shipped. Other holds (waiting for a folder, for the previous process) pass on their own and stay a wait.
public struct SdkMainHold: Equatable, Sendable {
  public var note: String

  /// The first words of the bridge's seal hold (`SEAL_HELD`, apps/bridge/src/sdk-thread/host-gate.ts).
  static let sealPrefix = "the host seal is not intact"

  /// What the app itself says about the seal right now: `sdk-host/seal-ok` (`ok <unix seconds>`) and `sdk-host/why/_seal` (its reason for
  /// withholding the seal). The same files and the same age rule the bridge judges the seal by (SEAL_MAX_AGE_S 120, SEAL_MAX_AHEAD_S 5).
  public struct SealFacts: Equatable, Sendable {
    public var seal: Data?
    public var why: String?
    public init(seal: Data?, why: String?) { self.seal = seal; self.why = why }

    /// The flag is there, says `ok <seconds>`, and is neither older than 120 s nor more than 5 s ahead.
    func ok(now: Date) -> Bool {
      guard let seal, let text = String(data: seal, encoding: .utf8) else { return false }
      let t = text.trimmingCharacters(in: .newlines)
      guard t.hasPrefix("ok "), let at = Double(t.dropFirst(3)), t.dropFirst(3).allSatisfy(\.isNumber) else { return false }
      let age = now.timeIntervalSince1970 - at
      return age <= 120 && age >= -5
    }
  }

  /// nil unless the supervisor's status says `starting` with the seal note AND the app says the seal is bad now: the flag is not ok and the app
  /// left a reason (`why/_seal`). The note alone is not enough: the supervisor outlives the app, a start made while the app was closed leaves
  /// the note on file, and a held start never republishes it, so after the app reopens the note is stale for a while. A flag that is missing
  /// with no reason is an app that has not published yet: that stays a wait. A standing hold is shown on every wait, whatever its start id.
  public static func read(_ data: Data?, facts: SealFacts, now: Date = Date()) -> SdkMainHold? {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], o["phase"] as? String == "starting",
      let note = SdkMainStop.line(o["note"]), note.lowercased().contains(sealPrefix)
    else { return nil }
    guard !facts.ok(now: now), let why = facts.why.flatMap({ SdkMainStop.line($0) }) else { return nil }
    return SdkMainHold(note: why)
  }

  /// The sentence on screen, by the app's own reason (`note` holds it). A signature that does not check out, or a bundle that lost its hook:
  /// put the app back. The app on disk replaced while it runs, or a hook file touched after the check: quit and open Talos again. Anything
  /// else (the lock, a fact or the flag that could not be written, the hook's python or folder): try again, and download it only if that persists.
  public var sentence: String {
    let n = note.lowercased()
    if n.contains("not the app that is running") || n.contains("changed after the app") { return OnboardingCopy.startHeldSealRunning }
    let bundle = ["code signature", "no permission hook inside it", "is not inside the talos app", "is missing or cannot be read"]
    if bundle.contains(where: n.contains) { return OnboardingCopy.startHeldSeal }
    return OnboardingCopy.startHeldOther
  }
}

/// The last error line of the bridge's log, for the copied details.
public enum BridgeLogTail {
  /// The log's name in the Talos home, and its line in the copied details (support text, kept out of the screen sources' word guard).
  public static let file = "bridge.log"
  public static func detailLine(_ err: String) -> String { "Last bridge error: \(err)" }
  /// The newest line of `data` (the end of `bridge.log`) that is an error: a pino-style JSON line whose `level` is `error` (or 50 and up),
  /// shown as its `msg`. nil when there is none. At most 200 characters.
  public static func lastError(_ data: Data?) -> String? {
    guard let data, let text = String(data: data, encoding: .utf8) else { return nil }
    for raw in text.split(whereSeparator: \.isNewline).reversed() {
      guard let o = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any] else { continue }
      let isError = (o["level"] as? String).map { ["error", "fatal"].contains($0.lowercased()) } ?? ((o["level"] as? Int).map { $0 >= 50 } ?? false)
      guard isError, let msg = SdkMainStop.line(o["msg"]) else { continue }
      return msg
    }
    return nil
  }
}
