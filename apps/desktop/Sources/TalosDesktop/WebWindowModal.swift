import AppKit
import Foundation
import TalosDesktopCore

extension WebController {
  /// Tells the companion where the page's open sheet is on the screen, or that none is (`modal_view`). Needs a signed-in page that is
  /// on screen; the page's rectangle is cut to the web view. A window that moves or resizes asks again, since the sheet goes with it.
  func applyModal() {
    var keepOut: CGRect?
    if signedIn, pageReady, let r = modalRect, let wv = webView, let w = window, windowVisibleForTest ?? (w.isVisible && !w.isMiniaturized && !NSApp.isHidden) {
      keepOut = CompanionPlacement.screenRect(of: r, in: w.convertToScreen(wv.convert(wv.bounds, to: nil)))
    }
    onModalKeepOut?(keepOut, modalIsComposer)
  }

  /// The page sends the new room a moment after a resize. Until then the terminal is cut to what the window has left.
  func windowDidResize(_ notification: Notification) {
    applyTerminal()
    applyShellPane()
    applyModal()
  }

  /// Hiding the app or showing it again moves the sheet with it: the keep-out is cleared and set again. Lives as long as the controller.
  func observeAppVisibilityForModal() {
    for name in [NSApplication.didHideNotification, NSApplication.didUnhideNotification] {
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        Task { @MainActor in self?.applyModal() }
      }
    }
  }

  func windowDidMiniaturize(_ notification: Notification) { applyModal() }
  func windowDidDeminiaturize(_ notification: Notification) { applyModal() }
  func windowDidMove(_ notification: Notification) { applyModal() }
}
