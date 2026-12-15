import Foundation

/// The app that can be asked to come to the front by its bundle id. The real one (`NSRunningApplication`) lives in the app; tests hand
/// in a fake that is only "running" when they say so.
public protocol AppActivating: Sendable {
  /// Whether an app with this bundle id is running now.
  func isRunning(bundleID: String) -> Bool
  /// Tells macOS that Talos hands the front over to that app (cooperative activation, macOS 14 and later: without it an app that is not
  /// frontmost is often refused when it asks another app to come forward). Called right before `activate`.
  func yieldActivation(toBundleID: String)
  /// Asks that app to bring its windows to the front. false: it is not running (nothing was done). true only means "asked": whether the
  /// app really came to the front is `frontmostBundleId`.
  func activate(bundleID: String) -> Bool
  /// The bundle id of the app that is frontmost right now (nil: unknown).
  var frontmostBundleId: String? { get }
}

/// macOS puts its "Install Command Line Developer Tools" window up from a helper app of its own, and it opens BEHIND a window that is
/// already in front (first real run, 2026-11-20: only a bouncing Dock icon showed it). Talos brings that helper forward itself: right
/// after it asks for the install, and again when the owner says "I don't see Apple's window".
public enum AppleInstallerFront {
  /// The bundle ids that can own Apple's install window, in the order they are tried. Verified on macOS 15.7: the first is the id of
  /// /System/Library/CoreServices/Install Command Line Developer Tools.app. A clean-VM finding of another id is added here, one line.
  public static let bundleIDs = ["com.apple.dt.CommandLineTools.installondemand"]
  public static var bundleID: String { bundleIDs[0] }

  /// Looks for Apple's installer, asks it to come forward and checks that it really is frontmost, trying again for a few seconds because
  /// it takes a moment to appear after `xcode-select --install`. true: the helper is frontmost (read from the system, not from what
  /// `activate` answered); false: it never appeared or stayed behind another window (the caller says so, it is not an error here).
  @discardableResult
  public static func bringForward(
    _ apps: AppActivating, attempts: Int = 12, interval: TimeInterval = 0.5,
    sleep: @Sendable (TimeInterval) async -> Void = { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }
  ) async -> Bool {
    for _ in 0..<max(1, attempts) {
      if Task.isCancelled { return false }
      if let id = bundleIDs.first(where: { apps.isRunning(bundleID: $0) }) {
        apps.yieldActivation(toBundleID: id)
        _ = apps.activate(bundleID: id)
      }
      // the raise happens on the main queue, so look after a pause (the pause is also the wait between looks)
      await sleep(interval)
      if isFrontmost(apps) { return true }
    }
    return false
  }

  /// Whether one of Apple's installer helpers is the frontmost app now.
  public static func isFrontmost(_ apps: AppActivating) -> Bool {
    guard let front = apps.frontmostBundleId else { return false }
    return bundleIDs.contains(front)
  }

  public static func isRunning(_ apps: AppActivating) -> Bool { bundleIDs.contains { apps.isRunning(bundleID: $0) } }
}

/// Whether Talos is running from a place that breaks updates and start-at-login, and why.
///
/// Verified in this app: a translocated copy (`.../AppTranslocation/<id>/d/Talos.app`, what macOS runs when a downloaded app was never
/// moved) cannot be updated (`AutoUpdater` refuses: the swap would land in the folder the temporary copy came from) and a login item
/// registered from it points at the temporary path. The updater also refuses /Applications (`AutoUpdater.swift:605`, install.sh:155
/// refuses system folders), so the one place that works is the owner's own ~/Applications, which is also where install.sh puts the app.
/// The agent's clone path does not depend on where the app runs from.
public enum AppLocation {
  public enum Reason: Equatable, Sendable {
    /// macOS runs it from a temporary copy.
    case temporary
    /// In /Applications (or below it): the updater will not install there.
    case systemApplications
    /// Anywhere else: Downloads, a disk image, the Desktop.
    case elsewhere
  }

  /// The one folder Talos moves itself into and updates in: ~/Applications.
  public static func destinationFolder(home: String) -> String { ((home as NSString).appendingPathComponent("Applications") as NSString).standardizingPath }

  /// A place the updater can work in: the owner's ~/Applications (one folder deep is fine).
  public static func isInstalledPlace(_ bundlePath: String, home: String) -> Bool {
    (bundlePath as NSString).standardizingPath.hasPrefix(destinationFolder(home: home) + "/")
  }

  /// In /Applications (or below it).
  public static func isSystemApplications(_ bundlePath: String) -> Bool { (bundlePath as NSString).standardizingPath.hasPrefix("/Applications/") }

  /// Why the "move" question is asked, nil when it is not: a real app bundle of a stamped release that is translocated, in
  /// /Applications, or outside ~/Applications. A development run is never asked.
  public static func moveReason(bundlePath: String, home: String, isRelease: Bool) -> Reason? {
    guard isRelease, bundlePath.hasSuffix(".app") else { return nil }
    if AutoUpdate.isTranslocated(bundlePath) { return .temporary }
    if isInstalledPlace(bundlePath, home: home) { return nil }
    return isSystemApplications(bundlePath) ? .systemApplications : .elsewhere
  }

  public static func shouldOfferMove(bundlePath: String, home: String, isRelease: Bool) -> Bool {
    moveReason(bundlePath: bundlePath, home: home, isRelease: isRelease) != nil
  }
}
