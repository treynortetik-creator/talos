import AppKit
import WebKit

/// The title bar goes with the page under it: a dark Talos on a light Mac has a dark one, and the other way round.
extension WebController {
  /// The page names its background (`theme-color`) and changes it with its look. Called for every new view.
  func followLook(of wv: WKWebView) {
    let again: @Sendable () -> Void = { [weak self] in Task { @MainActor in self?.applyLook() } }
    lookWatch = [
      wv.observe(\.themeColor) { _, _ in again() },
      NSApp.observe(\.effectiveAppearance) { _, _ in again() },
    ]
  }

  /// Until the page is up its colour is only a placeholder, and the window stays as it was.
  func applyLook() {
    guard pageReady, let wv = webView, let w = window else { return }
    Self.dress(w, as: wv, mac: NSApp.effectiveAppearance)
  }

  static func dress(_ w: NSWindow, as wv: WKWebView, mac: NSAppearance) {
    // a page that follows the Mac must go on seeing the Mac's own look, not the one the window gets here
    if wv.appearance?.name != mac.name { wv.appearance = mac }
    guard let c = wv.themeColor?.usingColorSpace(.sRGB) else { return }
    let look = NSAppearance(named: 0.299 * c.redComponent + 0.587 * c.greenComponent + 0.114 * c.blueComponent < 0.5 ? .darkAqua : .aqua)
    if w.appearance?.name != look?.name { w.appearance = look }
  }
}
