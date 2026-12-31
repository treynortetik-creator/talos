import AppKit
import Foundation
import ServiceManagement
import TalosDesktopCore

/// The real seams for `LoginItemManager`: `SMAppService.mainApp` and the user's LaunchAgents folder.
struct SMMainAppService: LoginItemService {
  var status: LoginItemPlan.Service {
    switch SMAppService.mainApp.status {
    case .enabled: return .enabled
    case .requiresApproval: return .requiresApproval
    case .notFound: return .notFound  // an ad-hoc app outside /Applications reports this (OBSERVED, DESKTOP-SPEC 6.5)
    default: return .notRegistered
    }
  }
  func register() throws { try SMAppService.mainApp.register() }
  func unregister() throws { try SMAppService.mainApp.unregister() }
}

struct RealLaunchAgentFiles: LaunchAgentFiles {
  func exists(_ path: String) -> Bool { FileManager.default.fileExists(atPath: path) }
  func write(_ data: Data, to path: String) throws {
    let dir = (path as NSString).deletingLastPathComponent
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try data.write(to: URL(fileURLWithPath: path), options: .atomic)
  }
  func remove(_ path: String) throws { try FileManager.default.removeItem(atPath: path) }
}

@MainActor
final class LoginItemController: ObservableObject {
  static let shared = LoginItemController()
  @Published private(set) var isOn = false
  @Published private(set) var message = ""
  /// Switched on, and macOS still has to allow it.
  private(set) var isPending = false

  private var manager: LoginItemManager {
    LoginItemManager(
      service: SMMainAppService(), files: RealLaunchAgentFiles(), home: NSHomeDirectory(),
      bundleId: Bundle.main.bundleIdentifier ?? "app.talos.desktop",
      executable: Bundle.main.executablePath ?? CommandLine.arguments[0])
  }

  /// Reads the system's answer again, every time Mac settings opens. A switch that waits for macOS approval says so on every
  /// look, not only right after it was pressed (M27).
  func refresh() {
    let m = manager
    isOn = m.isOn
    isPending = m.isPendingApproval
    if isPending {
      message = MacSettingsText.loginPending
    } else if message == MacSettingsText.loginPending {
      message = ""
    }
  }

  private var activeObserver: NSObjectProtocol?

  /// Called once at launch: reads the answer now, and again whenever Talos comes to the front (it can be changed in System Settings).
  func follow() {
    refresh()
    guard activeObserver == nil else { return }
    activeObserver = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) {
      [weak self] _ in MainActor.assumeIsolated { self?.refresh() }
    }
  }

  /// Keep-awake needs the app after a restart. Don't register twice or retry a pending approval.
  func enableIfNeeded() {
    refresh()
    if !isOn { set(true) }
  }

  /// True when it is as asked now (also while macOS still has to approve it).
  @discardableResult
  func set(_ on: Bool) -> Bool {
    let m = manager
    if on {
      switch m.turnOn() {
      case .registered, .fellBackToLaunchAgent: message = "Talos will start when you log in."
      case .needsApproval(let s): message = s
      case .failed(let e):
        PlainFailure.log("login item on", "\(e)")
        message = "That didn\u{2019}t work. Try again, or add Talos in System Settings under Login Items. \(PlainFailure.whereLine)"
      }
    } else {
      if case .failed(let e)? = m.turnOff() {
        PlainFailure.log("login item off", "\(e)")
        message = "That didn\u{2019}t work. Try again, or remove Talos in System Settings under Login Items. \(PlainFailure.whereLine)"
      } else {
        message = ""
      }
    }
    refresh()
    return isOn == on
  }
}
