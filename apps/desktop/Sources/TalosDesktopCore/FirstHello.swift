import Foundation
import os

/// The agent's first hello (the Hello screen of the new setup), asked for from the bridge, never typed into a chat. When setup ends the
/// app writes one small request file in the Talos home, `onboarding/hello.json`, which only the owner's user can write, and the bridge
/// (apps/bridge/src/onboarding-hello.ts) posts the hello from its own fixed text, with buttons under it, and tells
/// the agent how to go on from there. The file chooses only the phone variant (`connected` or `not_connected`); it carries no text, so
/// nothing here can change what the agent is told. The bridge makes it once per install and never for someone who has
/// already written in a chat.
public enum FirstHello {
  public static let folder = "onboarding"
  public static let fileName = "hello.json"

  public static func requestPath(talosHome: String) -> String { talosHome + "/" + folder + "/" + fileName }

  /// `{"v":1,"action":"hello","phone":"connected"|"not_connected","ts":"<ISO time>"}`. Nothing else.
  public static func requestBody(phoneConnected: Bool, now: Date) -> Data {
    let ts = ISOTime.string(now.timeIntervalSince1970)
    let phone = phoneConnected ? "connected" : "not_connected"
    return Data("{\"v\":1,\"action\":\"hello\",\"phone\":\"\(phone)\",\"ts\":\"\(ts)\"}".utf8)
  }

  private static let lastFailure = OSAllocatedUnfairLock(initialState: "")

  /// Logs a cause once: the request is tried again every few seconds. Always false.
  private static func failed(_ cause: String) -> Bool {
    let new = lastFailure.withLock { (last: inout String) -> Bool in
      defer { last = cause }
      return last != cause
    }
    if new { PlainFailure.log("greeting request", cause) }
    return false
  }

  /// Writes the request: the folder 0700, the file 0600, whole or not at all (a temporary file, then a rename). false: it could not be written.
  @discardableResult
  public static func writeRequest(talosHome: String, phoneConnected: Bool, now: Date = Date()) -> Bool {
    let dir = talosHome + "/" + folder
    let fm = FileManager.default
    do {
      try fm.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let tmp = dir + "/.hello-" + UUID().uuidString
      guard fm.createFile(atPath: tmp, contents: requestBody(phoneConnected: phoneConnected, now: now), attributes: [.posixPermissions: 0o600])
      else { return failed("file not written, errno \(errno)") }
      if rename(tmp, requestPath(talosHome: talosHome)) != 0 {
        let code = errno
        try? fm.removeItem(atPath: tmp)
        return failed("rename, errno \(code)")
      }
      return true
    } catch { return failed("folder: \(PlainFailure.codes(error))") }
  }
}

/// "Setup is still going": written when the agent's folder is made, removed when the owner reaches the end. A Mac whose setup was
/// cut short (the app quit after the folder was made) opens the setup again; a Mac that never had the marker is an existing install
/// and never sees it.
public enum OnboardingMarker {
  public static func path(home: String) -> String { AutoSetup.appFolder(home: home) + "/setup-in-progress" }

  public static func isPending(home: String, fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }) -> Bool {
    fileExists(path(home: home))
  }

  /// The setup screens show when there is no agent yet, or when this Mac's own setup was cut short.
  public static func isNeeded(configured: Bool, pending: Bool) -> Bool { OnboardingFlow.isNeeded(configured: configured) || pending }

  /// Writes the marker. One that is already there is left as it is, so its time stays the moment THIS setup began (a retry or an update
  /// later in the same setup must not move it past files a Join made in between: `OldRelayLeftovers` reads that time).
  @discardableResult
  public static func set(home: String) -> Bool {
    let p = path(home: home)
    if isPending(home: home) { return true }
    try? FileManager.default.createDirectory(atPath: (p as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    return FileManager.default.createFile(atPath: p, contents: Data())
  }

  /// When this setup began: the marker file's modification time (the file is empty; it is written once, by `set`). nil when there is no
  /// marker or its time cannot be read.
  public static func startedAt(home: String) -> Date? { OldRelayLeftovers.modified(path(home: home)) }

  /// The owner's "no server" choice, kept in a file beside the marker (never inside it: the marker's time is "setup began" and writing to
  /// it would move that). It is only read while the marker is there, and goes with it.
  public static func localOnlyPath(home: String) -> String { AutoSetup.appFolder(home: home) + "/setup-local-only" }

  /// Whether this setup, started earlier, was told to go on without a server.
  public static func isLocalOnly(home: String) -> Bool {
    isPending(home: home) && FileManager.default.fileExists(atPath: localOnlyPath(home: home))
  }

  /// Keeps (or drops) the choice. The marker file itself is not touched.
  public static func setLocalOnly(_ on: Bool, home: String) {
    let p = localOnlyPath(home: home)
    if !on { try? FileManager.default.removeItem(atPath: p); return }
    try? FileManager.default.createDirectory(atPath: (p as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    FileManager.default.createFile(atPath: p, contents: Data())
  }

  /// How much the agent asks, as chosen on Welcome: kept beside the marker from the press of Get started, because `desktop.json` gets it
  /// only once the folder is ready and a quit before that must not turn "Ask me" back into Auto.
  public static func permissionModePath(home: String) -> String { AutoSetup.appFolder(home: home) + "/setup-permission-mode" }

  /// The choice of a setup that was cut short; nil when no setup is going on or nothing was chosen. A file that cannot be read or says
  /// something else counts as the strictest choice, never as Auto.
  public static func permissionMode(home: String) -> PermissionMode? {
    let p = permissionModePath(home: home)
    guard isPending(home: home), FileManager.default.fileExists(atPath: p) else { return nil }
    return (try? String(contentsOfFile: p, encoding: .utf8)).flatMap(PermissionMode.init(rawValue:)) ?? .ask
  }

  public static func setPermissionMode(_ mode: PermissionMode, home: String) {
    let p = permissionModePath(home: home)
    try? FileManager.default.createDirectory(atPath: (p as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try? FileManager.default.removeItem(atPath: p)  // first: a write that fails must not leave an older, looser choice behind
    try? mode.rawValue.write(toFile: p, atomically: true, encoding: .utf8)
  }

  public static func clear(home: String) {
    try? FileManager.default.removeItem(atPath: path(home: home))
    try? FileManager.default.removeItem(atPath: localOnlyPath(home: home))
    try? FileManager.default.removeItem(atPath: permissionModePath(home: home))
    SetupResume.clear(home: home)
    RestoredAgent.clear(home: home)
  }
}

/// Keeps the hello pending until the bridge has taken it. The request file is read by the bridge only while it is up, and it ignores a
/// request older than ten minutes, so "write it once" is not enough: the app keeps a pending note (`hello-pending`, with the phone
/// variant) and, each time the agent's connection is up, writes a fresh request. The request file being gone again means the bridge took
/// it (made the hello, or knew it was already made or not wanted): then the note goes. One hello per install is the bridge's rule (kv);
/// this only makes sure it is asked for until answered.
public enum HelloDelivery {
  public static func pendingPath(home: String) -> String { AutoSetup.appFolder(home: home) + "/hello-pending" }

  public struct Pending: Equatable, Sendable {
    public var phoneConnected: Bool
    /// When the request file was last written (seconds since 1970); nil: not written yet.
    public var writtenAt: Double?
    public init(phoneConnected: Bool, writtenAt: Double? = nil) {
      self.phoneConnected = phoneConnected
      self.writtenAt = writtenAt
    }
  }

  public enum Action: Equatable, Sendable {
    case nothing
    /// Write (or write again) the request file.
    case write(phoneConnected: Bool)
    /// The bridge took the request: the note can go.
    case done
  }

  /// Older than this and the bridge would ignore the file: write a new one.
  public static let rewriteAfter: Double = 8 * 60

  /// What to do now. `bridgeUp`: the agent's connection is live. `requestExists`: the request file is on disk.
  public static func next(_ p: Pending?, bridgeUp: Bool, requestExists: Bool, now: Double) -> Action {
    guard let p else { return .nothing }
    if let at = p.writtenAt {
      if !requestExists { return .done }
      if now - at > rewriteAfter, bridgeUp { return .write(phoneConnected: p.phoneConnected) }
      return .nothing
    }
    return bridgeUp ? .write(phoneConnected: p.phoneConnected) : .nothing
  }

  public static func read(home: String) -> Pending? {
    guard let d = FileManager.default.contents(atPath: pendingPath(home: home)),
      let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any], let phone = o["phone"] as? String
    else { return nil }
    return Pending(phoneConnected: phone == "connected", writtenAt: (o["written_at"] as? NSNumber)?.doubleValue)
  }

  public static func save(_ p: Pending, home: String) {
    let path = pendingPath(home: home)
    try? FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    var o: [String: Any] = ["phone": p.phoneConnected ? "connected" : "not_connected"]
    if let w = p.writtenAt { o["written_at"] = w }
    if let d = try? JSONSerialization.data(withJSONObject: o) { FileManager.default.createFile(atPath: path, contents: d) }
  }

  public static func clear(home: String) { try? FileManager.default.removeItem(atPath: pendingPath(home: home)) }

  /// One look: does what `next` says. `talosHome`: where the bridge's home is. Returns the action it took.
  @discardableResult
  public static func tick(home: String, talosHome: String, bridgeUp: Bool, now: Date = Date()) -> Action {
    let exists = FileManager.default.fileExists(atPath: FirstHello.requestPath(talosHome: talosHome))
    let pending = read(home: home)
    let a = next(pending, bridgeUp: bridgeUp, requestExists: exists, now: now.timeIntervalSince1970)
    switch a {
    case .write(let phone):
      if FirstHello.writeRequest(talosHome: talosHome, phoneConnected: phone, now: now) {
        save(Pending(phoneConnected: phone, writtenAt: now.timeIntervalSince1970), home: home)
      }
    case .done: clear(home: home)
    case .nothing: break
    }
    return a
  }
}

/// When the setup screens open at launch, and the marker's life: a Mac that finished (or never started) setup is decided by whether
/// it is set up; the in-progress marker only matters for a setup the new screens themselves left half done.
public enum OnboardingLaunch {
  /// Open Talos, the chat window's Start Talos and Talos Help while setup is unfinished: the setup window is opened and true comes back,
  /// so the caller does nothing else. Once setup is finished nothing happens here.
  public static func takesDoor(configured: Bool, pending: Bool, open: (String) -> Void) -> Bool {
    guard OnboardingMarker.isNeeded(configured: configured, pending: pending) else { return false }
    open("onboarding")
    return true
  }

  /// Open the setup screens at launch? `shownThisRun`: they already opened since the app started.
  public static func shouldOpen(configured: Bool, pending: Bool, shownThisRun: Bool, dismissed: Bool = false) -> Bool {
    // the owner closed the screens on purpose: not again by itself (the menu's Set up Talos… still opens them)
    if shownThisRun || dismissed { return false }
    return configured ? pending : true
  }

  /// A Mac became set up by some other way (the Advanced route, an adopted agent) while the new screens were not running: the marker is
  /// stale, and goes. While they run, configured turning true is their own doing and the marker stays until they finish.
  public static func settle(configured: Bool, flowActive: Bool, home: String) {
    if configured, !flowActive { OnboardingMarker.clear(home: home) }
  }
}

/// "I closed the setup on purpose": remembered so the launch does not open it again by itself. A crash or a quit leaves nothing here, so the
/// next launch still opens a setup that was cut short. Opening the screens again (the menu) forgets it.
public enum OnboardingDismissal {
  public static func path(home: String) -> String { AutoSetup.appFolder(home: home) + "/setup-dismissed" }
  public static func isSet(home: String) -> Bool { FileManager.default.fileExists(atPath: path(home: home)) }
  public static func set(home: String) {
    try? FileManager.default.createDirectory(atPath: (path(home: home) as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    FileManager.default.createFile(atPath: path(home: home), contents: Data())
    SetupResume.clear(home: home)  // closed on purpose: the kept place and invite link go
  }
  public static func clear(home: String) { try? FileManager.default.removeItem(atPath: path(home: home)) }
}
