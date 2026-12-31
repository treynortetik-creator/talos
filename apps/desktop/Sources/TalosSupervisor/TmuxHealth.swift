import Foundation
import TalosDesktopCore

/// Whether the tmux that ships inside the app starts (#1386). Version 3.8 as built for the app crashed with SIGSEGV as soon as it ran,
/// on macOS 15 and 26, so an agent sent down the tmux path never started. The app starts the bundled copy once, on a private socket, before it uses it.
/// The answer is remembered per app version and macOS version in a small file (the next release, or an OS update, may make it work, and is asked
/// again), for the bundled copy only: a tmux the owner installed can be updated under us, so it is asked every time, as before.
/// A time-out is never remembered: a busy Mac says nothing about the tmux.
public enum TmuxHealth {
  public struct Check: Equatable, Sendable {
    public var works: Bool
    /// Why not, in a few plain words for the audit log. nil when it works.
    public var reason: String?
    /// This answer came from running tmux now, not from the remembered one.
    public var fresh: Bool
    /// It did not answer in time (as against crashing or refusing).
    public var timedOut: Bool
    public init(works: Bool, reason: String? = nil, fresh: Bool, timedOut: Bool = false) {
      (self.works, self.reason, self.fresh, self.timedOut) = (works, reason, fresh, timedOut)
    }
  }

  /// `15.7.7`: the Mac's system version, part of what an answer is remembered for.
  public static var osVersionString: String {
    let v = ProcessInfo.processInfo.operatingSystemVersion
    return "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
  }

  /// A busy Mac gets one more try on a new socket. A second timeout is still inconclusive.
  public static func probe(_ tmux: String, timeout: Double = 5) -> Check {
    retryTimeout(timeout) { attempt(tmux, timeout: $0) }
  }

  static func retryTimeout(_ timeout: Double, run: (Double) -> Check) -> Check {
    let first = run(timeout)
    return first.timedOut ? run(timeout * 2) : first
  }

  /// Asks tmux two things, each with a time limit, each in a process group of its own that is ended whole on a time-out. First `-V`, the
  /// version. That alone is NOT enough: `-V` prints and exits before tmux sets up its event loop, and that setup (`event_init`, libevent's
  /// signal init) is exactly where the bundled 3.8 crashed, so a tmux that answers `-V` can still die on any real command. Second,
  /// `start-server`, `new-session -d` and `kill-server` on a private socket in a folder of its own with no config file: the same setup the app's
  /// own start does, and nothing is left running. A crash (a signal ends the process), a nonzero exit and a version
  /// below the minimum (`TmuxCommands.versionIsSupported`) are all "does not work".
  private static func attempt(_ tmux: String, timeout: Double) -> Check {
    let v = ProcessRunner.run([tmux] + TmuxCommands.version(), timeout: timeout, killGroup: true)
    if let bad = failure(v, timeout: timeout, step: "version") { return bad }
    guard TmuxCommands.versionIsSupported(v.out) else { return Check(works: false, reason: "version not supported", fresh: true) }
    // a short path: a socket's name is limited to about 100 bytes
    let dir = NSTemporaryDirectory() + "talos-tp-" + String(UUID().uuidString.prefix(8))
    guard (try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])) != nil
    else { return Check(works: false, reason: "no folder for the check", fresh: true) }
    defer {
      // a step that failed after the session began must not leave a server on our private socket
      if FileManager.default.fileExists(atPath: dir + "/s") { _ = ProcessRunner.run([tmux, "-S", dir + "/s", "kill-server"], timeout: 2, killGroup: true) }
      try? FileManager.default.removeItem(atPath: dir)
    }
    // start-server, a session, then stop: the three steps the release build asks too (scripts/tmux-probe.sh)
    for (step, args) in [("start", ["start-server"]), ("session", ["new-session", "-d"]), ("stop", ["kill-server"])] {
      let s = ProcessRunner.run([tmux, "-S", dir + "/s", "-f", "/dev/null"] + args, timeout: timeout, killGroup: true)
      if let bad = failure(s, timeout: timeout, step: step) { return bad }
    }
    return Check(works: true, fresh: true)
  }

  private static func failure(_ r: RunResult, timeout: Double, step: String) -> Check? {
    if r.timedOut { return Check(works: false, reason: "\(step): no answer in \(Int(timeout.rounded(.up))) s", fresh: true, timedOut: true) }
    if r.status != 0 { return Check(works: false, reason: "\(step): ended with status \(r.status)", fresh: true) }
    return nil
  }

  /// `tmux` is inside the app's Helpers folder.
  public static func isBundled(_ tmux: String, dir: String?) -> Bool {
    guard let dir, !dir.isEmpty else { return false }
    return (tmux as NSString).deletingLastPathComponent == dir
  }

  /// The answer for `tmux`. The bundled copy is remembered in `cachePath` for `appVersion` and `osVersion`; any other tmux is asked every time.
  public static func check(
    _ tmux: String, bundledDir: String?, appVersion: String, osVersion: String = TmuxHealth.osVersionString, cachePath: String, timeout: Double = 5
  ) -> Check {
    guard isBundled(tmux, dir: bundledDir) else { return probe(tmux, timeout: timeout) }
    if let data = FileManager.default.contents(atPath: cachePath),
      let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      o["app_version"] as? String == appVersion, o["os_version"] as? String == osVersion, o["tmux"] as? String == tmux,
      let works = o["works"] as? Bool
    {
      return Check(works: works, reason: o["reason"] as? String, fresh: false)
    }
    let c = probe(tmux, timeout: timeout)
    guard !c.timedOut else { return c }  // never remembered
    var o: [String: Any] = ["app_version": appVersion, "os_version": osVersion, "tmux": tmux, "works": c.works]
    if let why = c.reason { o["reason"] = why }
    try? FileManager.default.createDirectory(atPath: (cachePath as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    if let out = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) { try? AtomicFile.write(out, to: cachePath, mode: 0o600) }
    return c
  }
}

/// Whether a tmux server of ours runs, by `ps` alone and whatever host the app picked: after the probe turns tmux down the host is not tmux,
/// and a pane Main that was started on `tmux -L talos` before may still be alive. Nothing is started or asked.
public enum TmuxServerCheck {
  public static func askPs() -> RunResult {
    ProcessRunner.run(["/bin/ps", "-u", "\(getuid())", "-o", "command="], env: ["PATH": "/usr/bin:/bin"], timeout: 5)
  }

  /// `ps` that cannot be read says "yes": never "gone".
  public static func runs(socket: String, ps: () -> RunResult = askPs) -> Bool { look(socket: socket, ps: ps) ?? true }

  /// The same look with "no answer" (nil) kept apart: a Mac that has just started can be too slow for `ps` (#2393).
  public static func look(socket: String, ps: () -> RunResult = askPs) -> Bool? {
    let r = ps()
    return r.ok ? TmuxPtyHost.listsServer(r.out, socket: socket) : nil
  }
}

/// A tmux that failed its start-up probe while a server of ours runs (a pane Main from before an update may be alive in it). Dropping to the
/// app's own terminal would make "is the agent running" always no, and the cold start would find Main's own claude holding the channels.
/// The bundled tmux crashing stays what it was (Main moves to the SDK).
public enum TmuxRescue {
  public static func keeps(_ check: TmuxHealth.Check, bundled: Bool, ownServerRuns: Bool) -> Bool {
    !check.works && ownServerRuns && (check.timedOut || !bundled)
  }

  /// True: use `tmux` for this launch. Writes the `tmux_probe_failed` line for a failure that is not the bundled one's (that one has its own).
  public static func apply(_ check: TmuxHealth.Check, tmux: String, bundledDir: String?, ownServerRuns: Bool, auditPath: String) -> Bool {
    guard !check.works else { return false }
    let bundled = TmuxHealth.isBundled(tmux, dir: bundledDir)
    let kept = keeps(check, bundled: bundled, ownServerRuns: ownServerRuns)
    if !bundled {
      let words = (check.reason ?? "unknown").replacingOccurrences(of: " ", with: "_")
      AuditLog.append(
        "\(ISO8601DateFormatter().string(from: Date())) app tmux_probe_failed reason=\(words) timed_out=\(check.timedOut ? 1 : 0) own_server=\(ownServerRuns ? 1 : 0) kept=\(kept ? 1 : 0)\n",
        to: auditPath)
    }
    return kept
  }
}

/// What the app does when the bundled tmux does not start: Main goes to the SDK by itself (`sdk_default: true`, the switch the bridge and
/// the supervisor both read), and the owner is told once in one plain line.
public enum TmuxFallback {
  public static let line = "Talos switched how your agent runs; nothing for you to do"

  /// Returns the line to show, or nil when there is nothing to say. The switch is written only on a FRESH failure (the first time for this app
  /// and macOS version), never from a remembered answer, so an owner who turns the SDK off later keeps that. Nothing is done when tmux works,
  /// there is no desktop.json yet (setup writes the switch itself), the owner pinned `main.runtime` by hand, Main was already on the SDK, the
  /// answer was a time-out, and the line is said only when the
  /// runtime then really reads as the SDK (the fleet-lead rule, with the bridge's config at `bridgeConfigPath`, can keep Main on the terminal).
  public static func apply(
    _ check: TmuxHealth.Check, configPath: String, bridgeConfigPath: String? = nil
  ) -> String? {
    guard !check.works, !check.timedOut, check.fresh, let data = FileManager.default.contents(atPath: configPath) else { return nil }
    let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    if (root?["main"] as? [String: Any])?["runtime"] != nil { return nil }
    let wasOn = SdkDefault.read(data)
    guard SdkDefault.write(true, atPath: configPath) == .written, !wasOn else { return nil }
    let after = MainRuntimeChoice.read(
      desktop: FileManager.default.contents(atPath: configPath), bridgeConfig: bridgeConfigPath.flatMap { FileManager.default.contents(atPath: $0) })
    return after.runtime == .sdk ? line : nil
  }

  /// One line in the audit log when the answer was just found (not each launch, for a remembered one).
  public static func audit(_ check: TmuxHealth.Check, to path: String) {
    guard check.fresh, !check.works else { return }
    let words = (check.reason ?? "unknown").replacingOccurrences(of: " ", with: "_")
    AuditLog.append("\(ISO8601DateFormatter().string(from: Date())) app tmux_probe_failed reason=\(words)\n", to: path)
  }
}
