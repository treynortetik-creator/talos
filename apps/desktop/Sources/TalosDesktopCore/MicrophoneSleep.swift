import Foundation

/// Closes the page's microphone when the display or the Mac goes to sleep. A capture that starts afterwards is closed too,
/// until the page has asked for the microphone again while awake: a question left open may still be answered.
@MainActor
public final class MicrophoneSleep {
  public var isOpen: () -> Bool = { false }
  /// Ends the capture and any open question; calls back when the page has answered.
  public var close: (@escaping @MainActor () -> Void) -> Void = { $0() }
  /// For a page too stuck to answer: it goes, and its microphone with it.
  public var replace: () -> Void = {}
  /// How long the page has to answer. The clock stands still while the Mac sleeps, so waking replaces no healthy page.
  public var wait: @MainActor () async -> Void = { try? await Task.sleep(for: .seconds(3), clock: .suspending) }
  private var asleep = false
  private var slept = false

  public init() {}

  public func watch(_ center: NotificationCenter, sleeps: [Notification.Name], wakes: [Notification.Name]) {
    // Handled before the post returns: nothing queued is sure to run before the Mac sleeps.
    for name in sleeps + wakes {
      let sleeping = sleeps.contains(name)
      _ = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.turn(asleep: sleeping) }
      }
    }
  }

  private func turn(asleep: Bool) {
    self.asleep = asleep
    guard asleep else { return }
    slept = true
    shut()
  }

  /// The page asks for the microphone.
  public func asked() {
    if !asleep { slept = false }
  }

  /// The capture's state changed.
  public func changed() {
    if slept && isOpen() { shut() }
  }

  private func shut() {
    let open = isOpen()
    var answered = false
    close { answered = true }
    guard open else { return }
    Task {
      await wait()
      if !answered { replace() }
    }
  }
}
