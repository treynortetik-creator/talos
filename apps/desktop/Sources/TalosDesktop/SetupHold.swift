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
      center.addObserver(self, selector: #selector(willClose), name: NSWindow.willCloseNotification, object: window)
      center.addObserver(self, selector: #selector(seen), name: NSWindow.didChangeOcclusionStateNotification, object: window)
      center.addObserver(self, selector: #selector(seen), name: NSWindow.didBecomeKeyNotification, object: window)
    }

    @objc private func willClose() {
      wasClosed = true
      watch.closed()
      if OnboardingLaunch.isDeliberateClose(finished: watch.finished(), needed: watch.needed(), appQuitting: OnboardingShared.appQuitting) {
        OnboardingDismissal.set(home: watch.home)
      }
    }

    @objc private func seen() {
      guard wasClosed, window?.isVisible == true else { return }
      wasClosed = false
      OnboardingDismissal.clear(home: watch.home)
      watch.reopened()
    }
  }
}
