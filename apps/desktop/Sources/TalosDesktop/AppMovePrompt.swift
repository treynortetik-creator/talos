import AppKit
import Foundation
import TalosDesktopCore
import TalosSupervisor

/// The first-launch question "Move Talos to your Applications folder?" (the one most Mac apps ask), asked BEFORE the supervisor starts
/// (from `TalosApp.init`), only for a release build that runs from a temporary copy or from outside /Applications and ~/Applications.
/// A copy opened from /Applications is not asked: it moves at once and says so in one line (#1422). A yes copies the
/// app into ~/Applications, clears the download flag on the copy, opens it and quits this one; nothing of Talos is running yet, so the
/// quit stops nothing. A Talos that is already running is brought forward instead and this one quits without asking. Every failure and
/// every "left alone" is said in an alert, never skipped (a silent move from /Applications says each kind once).
@MainActor
enum AppMovePrompt {
  static let declinedKey = "app.moveToApplications.declined"
  /// One key per kind of alert a silent move from /Applications can end in, so each is said once.
  static func alertedKey(_ kind: AppMoveOffer.AlertKind) -> String { "app.moveToApplications.alerted." + kind.rawValue }
  /// Written by an earlier version for a tidy that no longer exists; removed at launch.
  private static let retiredMarkerKey = "app.moveToApplications.moved"

  /// Whether a process other than this one runs an app with this bundle id.
  static func otherInstance() -> NSRunningApplication? {
    NSRunningApplication.runningApplications(withBundleIdentifier: AppMover.bundleID).first { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }
  }

  /// The signing Team ID of a bundle (`codesign -dv`), nil when unsigned or unknown.
  nonisolated static func team(of path: String) -> String? {
    let r = ProcessRunner.run(["/usr/bin/codesign", "-dv", "--verbose=2", path], timeout: 20)
    for line in (r.err + "\n" + r.out).split(separator: "\n") where line.hasPrefix("TeamIdentifier=") {
      let t = line.dropFirst("TeamIdentifier=".count).trimmingCharacters(in: .whitespaces)
      return t.isEmpty || t == "not set" ? nil : t
    }
    return nil
  }

  /// Whether the app at this path is running now, by its bundle URL (never by name).
  nonisolated static func isRunning(path: String) -> Bool {
    let url = URL(fileURLWithPath: path).resolvingSymlinksInPath()
    return NSWorkspace.shared.runningApplications.contains { $0.bundleURL?.resolvingSymlinksInPath() == url }
  }

  /// Asks the copy at this path to quit, then waits for it to be gone (a bit longer than its own held quit). false: it is still running.
  /// Gone is read from the process itself: `isTerminated` only changes when the run loop turns, and this waits on the main thread.
  nonisolated static func quit(path: String) -> Bool {
    let url = URL(fileURLWithPath: path).resolvingSymlinksInPath()
    let apps = NSWorkspace.shared.runningApplications.filter { $0.bundleURL?.resolvingSymlinksInPath() == url }
    for a in apps { a.terminate() }
    return AppQuitWait.untilGone(apps.map { $0.processIdentifier }, alive: AppQuitWait.pidAlive, pause: { Thread.sleep(forTimeInterval: $0) })
  }

  @discardableResult
  static func runIfNeeded(
    bundlePath: String = Bundle.main.bundlePath, home: String = NSHomeDirectory(),
    isRelease: Bool = (Bundle.main.object(forInfoDictionaryKey: "TalosSourceCommit") as? String).map { !$0.isEmpty } ?? false,
    defaults: UserDefaults = .standard, otherRunning: (() -> NSRunningApplication?)? = nil,
    ask: ((AppLocation.Reason) -> Bool)? = nil, confirmReplace: (() -> Bool)? = nil, terminate: ((String) -> Bool)? = nil,
    move: ((String) -> AppMover.Outcome)? = nil, relaunch: ((String) -> Void)? = nil,
    report: ((String, String) -> Void)? = nil
  ) -> AppMoveOffer.Result {
    defaults.removeObject(forKey: retiredMarkerKey)
    let other = (otherRunning ?? { otherInstance() })()
    return AppMoveOffer.run(
      bundlePath: bundlePath, home: home, isRelease: isRelease, declinedBefore: defaults.bool(forKey: declinedKey),
      otherInstanceRunning: other != nil,
      ask: ask ?? { askUser($0) },
      move: move ?? {
        AppMover.move(
          from: $0, home: home,
          seam: AppMover.liveSeam(
            runTool: { ProcessRunner.run($0, timeout: 120).ok }, team: { team(of: $0) }, isRunning: { isRunning(path: $0) },
            terminate: terminate ?? { quit(path: $0) }, confirmReplace: confirmReplace ?? { askReplace() }))
      },
      relaunch: relaunch ?? { openAndQuit($0) },
      activateOther: { _ = other?.activate(options: [.activateAllWindows]); if otherRunning == nil { quitNow() } },
      rememberDecline: { defaults.set(true, forKey: declinedKey) },
      report: report ?? { showAlert(title: $0, message: $1) },
      otherPath: other?.bundleURL?.path, facts: { BundleFacts.read(path: $0, team: nil, running: false) },
      alertedBefore: { defaults.bool(forKey: alertedKey($0)) }, rememberAlerted: { defaults.set(true, forKey: alertedKey($0)) },
      forgetAlerted: { for kind in AppMoveOffer.AlertKind.allCases { defaults.removeObject(forKey: alertedKey(kind)) } })
  }

  private static func askUser(_ reason: AppLocation.Reason) -> Bool {
    NSApplication.shared.activate(ignoringOtherApps: true)
    let a = NSAlert()
    a.messageText = AppMoveCopy.title
    a.informativeText = AppMoveCopy.body(reason)
    a.addButton(withTitle: AppMoveCopy.move)
    a.addButton(withTitle: AppMoveCopy.doNotMove)
    return a.runModal() == .alertFirstButtonReturn
  }

  private static func askReplace() -> Bool {
    NSApplication.shared.activate(ignoringOtherApps: true)
    let a = NSAlert()
    a.messageText = AppMoveCopy.replaceTitle
    a.informativeText = AppMoveCopy.replaceBody
    a.addButton(withTitle: AppMoveCopy.replace)
    a.addButton(withTitle: AppMoveCopy.keepOlder)
    return a.runModal() == .alertFirstButtonReturn
  }

  private static func showAlert(title: String, message: String) {
    NSApplication.shared.activate(ignoringOtherApps: true)
    let a = NSAlert()
    a.alertStyle = .warning
    a.messageText = title
    a.informativeText = message
    a.runModal()
  }

  /// Runs before the supervisor, the web server and every window exist: leaving now stops nothing.
  private static func quitNow() { exit(0) }

  /// The moved copy opens after this app has quit (a second copy never runs beside the first).
  private static func openAndQuit(_ dest: String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    p.arguments = AppRelaunch.arguments(pid: ProcessInfo.processInfo.processIdentifier, app: dest)
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    do {
      try p.run()
      quitNow()
    } catch {
      showAlert(title: AppMoveCopy.failedTitle, message: AppMoveCopy.failed("Talos copied itself to \(dest) but couldn't open it."))
    }
  }
}
