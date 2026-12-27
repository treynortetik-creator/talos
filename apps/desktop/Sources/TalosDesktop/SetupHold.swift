import AppKit
import SwiftUI
import TalosDesktopCore

/// Setup in progress keeps the big window from opening by itself (`OnboardingLaunch.holdsMainWindow`). Wired at launch; a test sets its own.
@MainActor
enum SetupHold {
  static var holds: (BigWindowDoor) -> Bool = { _ in false }
}

extension WebController {
  /// The agent moved to another Mac: the page has nothing to show here any more. True when its window was open.
  func hideForMove() -> Bool {
    guard let window, window.isVisible else { return false }
    window.orderOut(nil)
    return true
  }

  /// During setup the page is loaded (it has a code to take) and, unless this door is let through, its window stays where it is.
  func showUnlessSettingUp(_ door: BigWindowDoor = .unasked) {
    guard SetupHold.holds(door) else { return show() }
    prepare()
    if loadFailed { retryNow() }
  }
}

/// The setup window's close, heard from AppKit: SwiftUI's `onDisappear` does not run when the red button closes it. A close before the end while
/// setup is still needed, outside a quit, is the owner's own; the same window seen again is opened again.
struct SetupWindowWatch: NSViewRepresentable {
  let home: String
  let finished: @MainActor () -> Bool
  let needed: @MainActor () -> Bool
  let closed: @MainActor () -> Void
  let reopened: @MainActor () -> Void

  func makeNSView(context: Context) -> Watcher { Watcher(self) }
  func updateNSView(_ view: Watcher, context: Context) { view.watch = self }

  final class Watcher: NSView {
    var watch: SetupWindowWatch
    private var wasClosed = false
    /// Once in a run of the app: after that the window stays where the person put it.
    private static var placed = false

    init(_ watch: SetupWindowWatch) {
      self.watch = watch
      super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { nil }

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      let center = NotificationCenter.default
      center.removeObserver(self)
      guard let window else { return }
      DispatchQueue.main.async { [weak self] in self?.place() }  // once SwiftUI has given the window its size
      center.addObserver(self, selector: #selector(willClose), name: NSWindow.willCloseNotification, object: window)
      center.addObserver(self, selector: #selector(seen), name: NSWindow.didChangeOcclusionStateNotification, object: window)
      center.addObserver(self, selector: #selector(seen), name: NSWindow.didBecomeKeyNotification, object: window)
    }

    /// Clear of macOS's notes (`SetupPlace`), and only for a setup that is really going on.
    private func place() {
      guard !Self.placed, watch.needed(), let window, let screen = window.screen ?? NSScreen.main else { return }
      window.setFrameOrigin(SetupPlace.origin(window: window.frame.size, visible: screen.visibleFrame))
    }

    @objc private func willClose() {
      wasClosed = true
      watch.closed()
      if OnboardingLaunch.isDeliberateClose(finished: watch.finished(), needed: watch.needed(), appQuitting: OnboardingShared.appQuitting) {
        OnboardingDismissal.set(home: watch.home)
      }
    }

    @objc private func seen() {
      if !Self.placed, window?.isVisible == true {
        place()  // again: SwiftUI puts back the place it remembers just before it shows the window
        Self.placed = true
      }
      guard wasClosed, window?.isVisible == true else { return }
      wasClosed = false
      OnboardingDismissal.clear(home: watch.home)
      watch.reopened()
    }
  }
}
