import Foundation
import os

/// The relay an earlier install left in the app home (#1362). `bridge.env` still names the old relay and `bridge.key` is the old key, so
/// a fresh setup finds a relay at once and then fails at Connect this Mac against a server that no longer knows this Mac.
///
/// `bridge.key` is this Mac's identity: paired phones pin its fingerprint, so moving a WORKING install's key makes every phone refuse the
/// Mac. These files therefore move only on the owner's own press of "Continue without an invite" on a fresh setup, and only when nothing says
/// they may be in use. Every doubt (an unreadable file, a status file that is missing or odd, a pid that is alive, a file whose age cannot
/// be told from the setup's start) means: move nothing.
///
/// They are renamed into `<home>/app-old-<date>[-n]/`, never deleted and never overwritten. `supervisor.json`, `config.json` and
/// `desktop.json` are not looked at here: other rules own them.
public enum OldRelayLeftovers {
  /// What is moved when it is there. `bridge.env` is not in this list: it goes only when it names a relay (`plan`).
  static let names = [
    "bridge.key", "bridge.key.next", "bridge.key.prev", "bridge.key.replaced", "bridge.key.undone", "join-keys", "devices.json",
    "enroll-pending",
  ]

  /// A name that is there, a link to nothing included (`fileExists` follows links and would call a dangling one absent).
  public static func present(_ path: String) -> Bool {
    var st = stat()
    return lstat(path, &st) == 0
  }

  /// What a set-aside did.
  public enum Outcome: Equatable, Sendable {
    /// Nothing was planned (or the plan was empty because something said the files are in use).
    case nothing
    /// Moved into this folder (full path).
    case moved(folder: String)
    /// A move failed and every file already moved was put back: everything is as it was.
    case notMoved
    /// A move failed and these names could not be put back: they are in `folder`.
    case stuck(folder: String, names: [String])
    /// What would move now is not what the owner was shown (a bridge exited, the date rolled over, a file came or went): nothing moved.
    case changed
  }

  /// What a move would do: the files, in order, and the folder (full path) they would go into. The screen shows it before the press; the
  /// press moves only when the plan is still this one.
  public struct Plan: Equatable, Sendable {
    public let files: [String]
    public let folder: String
    public init(files: [String], folder: String) {
      self.files = files
      self.folder = folder
    }
  }

  /// Whether this setup has begun (`OnboardingMarker`), and when.
  public enum SetupMarker: Equatable, Sendable {
    /// No marker: nothing of this setup was done yet.
    case absent
    /// The marker is there since this time (nil: the time cannot be read).
    case since(Date?)
  }

  /// The modification time of a name (a link is not followed), or nil when it cannot be read.
  public static func modified(_ path: String) -> Date? {
    var st = stat()
    guard lstat(path, &st) == 0 else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(st.st_mtimespec.tv_sec) + TimeInterval(st.st_mtimespec.tv_nsec) / 1_000_000_000)
  }

  /// The marker as it is on disk now.
  public static func setupMarker(userHome: String) -> SetupMarker {
    OnboardingMarker.isPending(home: userHome) ? .since(OnboardingMarker.startedAt(home: userHome)) : .absent
  }

  /// A bridge MAY be running on this home. Judged fail closed: only a status file that is readable, of the known shape and naming a pid
  /// that is dead counts as "not running". A missing, unreadable, torn or odd file, or a pid that is alive (whatever the file's age: a
  /// bridge that wrote nothing for a minute is still the owner of the key), all count as "may be running". A missing file counts too: no
  /// better positive signal is available, and a bridge that never wrote one has never run here, which leaves nothing to prove the relay dead.
  public static func bridgeLive(
    home: String, read: (String) -> Data? = { FileManager.default.contents(atPath: $0) },
    pidAlive: (Int32) -> Bool = BridgeStatus.processAlive
  ) -> Bool {
    guard let data = read(home + "/status.json"), let status = BridgeStatus.decode(data) else { return true }
    return pidAlive(status.pid)
  }

  /// Whether a `desktop.json` existed on this launch: the file itself, or ANY `desktop-old-*.json` that `StaleConfig` moved aside in its
  /// folder (whatever the day). Either way this install had a setup, so its relay may be the live one.
  public static func desktopJsonExisted(
    configPath: String, exists: (String) -> Bool = present,
    list: (String) -> [String] = { (try? FileManager.default.contentsOfDirectory(atPath: $0)) ?? [] }
  ) -> Bool {
    if exists(configPath) { return true }
    let dir = (configPath as NSString).deletingLastPathComponent
    let stem = ((configPath as NSString).lastPathComponent as NSString).deletingPathExtension
    let ext = (configPath as NSString).pathExtension
    return list(dir).contains { $0.hasPrefix(stem + "-old-") && (ext.isEmpty || $0.hasSuffix("." + ext)) }
  }

  /// The paths to move aside, in a fixed order. Empty when ANY of: a `desktop.json` existed, a bridge may be running, `bridge.env` is there
  /// but cannot be read, `bridge.env` names no relay (or is not there), none of the files exist, or setup has begun and a planned file is not
  /// provably older than it.
  ///
  /// The setup marker protects what a Join made earlier in this same setup. A file whose modification time is OLDER than the marker's was
  /// there before this setup began and may move. If ANY planned file is as new as the marker or newer, or its time or the marker's cannot be
  /// read, the answer is empty.
  public static func plan(
    home: String, hasDesktopJson: Bool, marker: SetupMarker, bridgeLive: Bool, exists: (String) -> Bool = present,
    read: (String) -> String? = { try? String(contentsOfFile: $0, encoding: .utf8) },
    modified: (String) -> Date? = OldRelayLeftovers.modified
  ) -> [String] {
    if hasDesktopJson || bridgeLive { return [] }
    let env = home + "/bridge.env"
    guard exists(env), let text = read(env), RelayConfig.envValue("TALOS_APP_RELAY_URL", in: text) != nil else { return [] }
    let files = [env] + names.filter { exists(home + "/" + $0) }.map { home + "/" + $0 }
    if case .since(let began) = marker {
      guard let began else { return [] }
      for f in files {
        guard let t = modified(f), t < began else { return [] }
      }
    }
    return files
  }

  /// Everything the decision reads, gathered the way the app does: `hasDesktopJson` is whether one existed this launch (`desktopJsonExisted`).
  public static func currentPlan(
    home: String, userHome: String = NSHomeDirectory(), hasDesktopJson: Bool, now: Date = Date(),
    marker: (String) -> SetupMarker = { setupMarker(userHome: $0) },
    bridgeLive: (String) -> Bool = { bridgeLive(home: $0) },
    exists: (String) -> Bool = present,
    read: (String) -> String? = { try? String(contentsOfFile: $0, encoding: .utf8) },
    modified: (String) -> Date? = OldRelayLeftovers.modified
  ) -> Plan? {
    let files = plan(
      home: home, hasDesktopJson: hasDesktopJson, marker: marker(userHome), bridgeLive: bridgeLive(home), exists: exists, read: read,
      modified: modified)
    guard !files.isEmpty else { return nil }
    return Plan(files: files, folder: StaleConfig.backupPath(beside: home + "/app", now: now, exists: exists))
  }

  /// The unified log (names of files only, never their contents).
  public static func audit(_ line: String) {
    os_log("%{public}@", log: OSLog(subsystem: "com.talos.desktop", category: "old-relay"), type: .error, line)
  }

  /// Moves the planned files into `<home>/app-old-<date>[-n]/`, but only when the plan now is `expected` (what the owner was shown); a
  /// different plan moves nothing and says `.changed`. A move that fails puts back the ones already moved (`.notMoved`); a put-back that
  /// fails too is logged and reported (`.stuck`), and nothing is deleted. A link is renamed as a link: what it points to is never opened,
  /// moved or changed. `userHome` is where the setup marker is (`OnboardingMarker`), `home` the Talos home.
  @discardableResult
  public static func setAside(
    home: String, userHome: String = NSHomeDirectory(), hasDesktopJson: Bool, expected: Plan?, now: Date = Date(),
    marker: (String) -> SetupMarker = { setupMarker(userHome: $0) },
    bridgeLive: (String) -> Bool = { bridgeLive(home: $0) },
    exists: (String) -> Bool = present,
    read: (String) -> String? = { try? String(contentsOfFile: $0, encoding: .utf8) },
    modified: (String) -> Date? = OldRelayLeftovers.modified,
    move: (String, String) -> Bool = { rename($0, $1) == 0 },
    log: (String) -> Void = OldRelayLeftovers.audit
  ) -> Outcome {
    let current = currentPlan(
      home: home, userHome: userHome, hasDesktopJson: hasDesktopJson, now: now, marker: marker, bridgeLive: bridgeLive, exists: exists,
      read: read, modified: modified)
    guard current == expected else { return .changed }
    guard let current else { return .nothing }
    let dir = current.folder
    do { try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: false) } catch { return .notMoved }
    var moved: [(from: String, to: String)] = []
    for f in current.files {
      let to = dir + "/" + (f as NSString).lastPathComponent
      if move(f, to) {
        moved.append((f, to))
        continue
      }
      var stuck: [String] = []
      for m in moved.reversed() where !move(m.to, m.from) {
        stuck.append((m.from as NSString).lastPathComponent)
        log("could not put back \((m.from as NSString).lastPathComponent) from \((dir as NSString).lastPathComponent)")
      }
      if stuck.isEmpty {
        rmdir(dir)  // the folder just made, and empty again
        return .notMoved
      }
      return .stuck(folder: dir, names: stuck.reversed())
    }
    return .moved(folder: dir)
  }
}
