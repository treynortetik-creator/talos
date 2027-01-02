import AppKit
import Foundation
import TalosDesktopCore

extension WebController {
  /// Tells the companion where the page's open sheet is on the screen, or that none is (`modal_view`), and where its controls are
  /// (`controls_view`). Needs a signed-in page that someone can see (`pageCanBeSeen`); the page's rectangle is cut to the web view.
  /// A window that moves or resizes asks again, since the sheet goes with it.
  func applyModal() { applyMacSettings() }

  /// The end of `applyMacSettings`, which lays this app's own settings over the page or takes them away: the page knows nothing of their buttons.
  func tellCompanion() {
    var keepOut: CGRect?
    var controls: [CGRect] = []
    if signedIn, pageReady, modalRect != nil || !controlRects.isEmpty || macPanel.isShown, let wv = webView, let w = window, windowVisibleForTest ?? pageCanBeSeen(w) {
      let web = w.convertToScreen(wv.convert(wv.bounds, to: nil))
      keepOut = modalRect.flatMap { CompanionPlacement.screenRect(of: $0, in: web) }
      controls = controlRects.compactMap { CompanionPlacement.screenRect(of: $0, in: web) }
      if macPanel.isShown {
        let part = w.convertToScreen(macPanel.view.convert(macPanel.view.bounds, to: nil)).intersection(web)
        if !part.isEmpty { controls += CompanionPlacement.settingsRects(part) }
      }
    }
    for view in overlays.shownViews {
      if let w = view.window { controls += CompanionPlacement.settingsRects(w.convertToScreen(view.convert(view.bounds, to: nil))) }
    }
    onModalKeepOut?(keepOut, modalIsComposer, controls)
  }

  /// On screen, and not wholly behind other windows (`isVisible` stays true there): he floats above every app, and must not step
  /// aside for a button nobody can see (issue 1581). The same rule as `viewedThread`.
  private func pageCanBeSeen(_ w: NSWindow) -> Bool {
    w.isVisible && !w.isMiniaturized && !NSApp.isHidden && (w.isKeyWindow || w.occlusionState.contains(.visible))
  }

  /// The page sends the new room a moment after a resize. Until then the terminal is cut to what the window has left.
  func windowDidResize(_ notification: Notification) {
    macPanel.resized()
    overlays.resized()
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

  /// The new place may be told only after the edge is let go: the pause counts from here.
  func windowDidEndLiveResize(_ notification: Notification) {
    macPanel.resized()
    overlays.resized()
  }
  func windowDidMiniaturize(_ notification: Notification) { applyModal() }
  func windowDidDeminiaturize(_ notification: Notification) { applyModal() }
  func windowDidMove(_ notification: Notification) {
    overlays.resized()
    applyModal()
  }
  func windowDidChangeOcclusionState(_ notification: Notification) { applyModal() }
  // The key window counts as seen, and the cover may be reported before the window stops being key: ask again on both.
  func windowDidBecomeKey(_ notification: Notification) {
    overlays.resized()
    applyModal()
  }
  func windowDidResignKey(_ notification: Notification) {
    overlays.end(.lostKey)
    applyModal()
  }
}
