import Foundation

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
}
