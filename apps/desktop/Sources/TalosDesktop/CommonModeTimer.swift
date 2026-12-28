import AppKit
import CoreGraphics

extension Timer {
  /// A repeating timer on the main run loop in `.common` modes, so it keeps firing while AppKit holds a quit (`.terminateLater` runs the loop in
  /// NSModalPanelRunLoopMode, which a `scheduledTimer` in the default mode never sees). The status copies the menu and the quit read are fed by
  /// such timers; in the default mode they froze for the whole hold (#1865).
  @MainActor
  static func commonRepeating(every seconds: TimeInterval, _ fire: @escaping @Sendable (Timer) -> Void) -> Timer {
    let t = Timer(timeInterval: seconds, repeats: true, block: fire)
    RunLoop.main.add(t, forMode: .common)
    return t
  }

  /// A repeating timer that comes every `seconds`, and only every `idle` seconds while `quiet` says so. What must be seen at once comes as an
  /// event beside it (`Supervisor.onStatus`, `WorkerManager.onPublished`). It is due at once when Talos comes to the front or a menu opens.
  @MainActor
  static func paced(
    every seconds: TimeInterval, idle: TimeInterval, mode: RunLoop.Mode = .common, quiet: @escaping @MainActor () -> Bool = { Attendance.nobody },
    _ fire: @escaping @MainActor () -> Void
  ) -> Timer {
    let t = Timer(timeInterval: seconds, repeats: true) { t in
      nonisolated(unsafe) let t = t  // it fires on the main run loop
      MainActor.assumeIsolated {
        fire()
        if t.isValid, quiet() { t.fireDate = Date(timeIntervalSinceNow: idle) }
      }
    }
    t.tolerance = seconds / 10
    RunLoop.main.add(t, forMode: mode)
    Attendance.follow(t)
    return t
  }
}

/// Whether anybody is at Talos on this Mac, for the timers above.
@MainActor
enum Attendance {
  static let untouched: TimeInterval = 120
  /// Nobody touched the Mac for two minutes, or Talos is not in front and shows no window of its own but the page and the terminal. Never while
  /// it quits: the quit reads what the timers feed.
  static var nobody: Bool {
    if SuperviseAgentHost.shared.quitStopping { return false }
    if let any = CGEventType(rawValue: ~0), CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: any) >= untouched { return true }
    return NSApp?.isActive != true && !ownWindowOpen
  }
  /// One of our own windows, or the page's Mac settings.
  static var ownWindowOpen: Bool {
    WebController.shared.macPanel.isShown
      || NSApp?.windows.contains { $0.isVisible && $0.styleMask.contains(.titled) && !($0 is WebNSWindow) && !($0 is TerminalNSWindow) } == true
  }

  private static let timers = NSHashTable<Timer>.weakObjects()
  private static var observers: [NSObjectProtocol] = []
  static func follow(_ t: Timer) {
    timers.add(t)
    guard observers.isEmpty else { return }
    for name in [NSApplication.didBecomeActiveNotification, NSMenu.didBeginTrackingNotification] {
      observers.append(
        NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
          MainActor.assumeIsolated { for t in timers.allObjects where t.isValid { t.fireDate = Date() } }
        })
    }
  }
}

/// Runs `work` on the main run loop, also in the modal loop of a held quit, where the main queue is never drained (#1865).
func onMainLoop(_ work: @escaping @MainActor @Sendable () -> Void) {
  RunLoop.main.perform(inModes: [.common]) { MainActor.assumeIsolated { work() } }
  CFRunLoopWakeUp(CFRunLoopGetMain())
}
