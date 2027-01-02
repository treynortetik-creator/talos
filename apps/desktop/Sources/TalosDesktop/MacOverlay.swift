import AppKit

/// Why the window under an overlay is no longer what it was. `navigated`, `died`, `signedOut` and `serverChanged`: the page the overlay came up
/// over is gone. `hidden`: the window was closed. `lostKey`: it is no longer the key window.
enum OverlayEnd { case navigated, died, signedOut, hidden, lostKey, serverChanged }

/// Something of this app's own laid over the whole Talos window (`TalosContentView.lay`). It is added to `WebController.overlays` once and calls
/// `changed()` there each time it comes up or goes away. While one is shown there is no page terminal, Terminal pane or settings part, and the
/// page's `alert` and `confirm` show nothing.
@MainActor
protocol MacOverlay: AnyObject {
  var isShown: Bool { get }
  /// What it draws, which the character keeps off.
  var view: NSView { get }
  /// Told to every overlay, shown or not. It decides itself whether it goes.
  func ended(_ why: OverlayEnd)
  /// The window changed size, moved or became key.
  func resized()
  /// A Tab key before any view sees it. true: handled here.
  func tab(_ event: NSEvent) -> Bool
  /// A key before any view sees it. true: it goes nowhere.
  func refusesKey(_ event: NSEvent) -> Bool
}

extension MacOverlay {
  func tab(_ event: NSEvent) -> Bool { false }
  func refusesKey(_ event: NSEvent) -> Bool { false }
}

/// The overlays of the Talos window, and what the window asks of them. Empty until one is added.
@MainActor
final class MacOverlays {
  private var all: [any MacOverlay] = []
  private var waiting: [@MainActor (Bool) -> Void] = []
  /// The window's: lays its terminal, Terminal pane and settings part again.
  var onChange: () -> Void = {}

  var isShown: Bool { all.contains { $0.isShown } }
  var shownViews: [NSView] { all.filter { $0.isShown }.map(\.view) }

  func add(_ overlay: any MacOverlay) {
    if !all.contains(where: { $0 === overlay }) { all.append(overlay) }
  }

  /// An overlay came up or went away.
  func changed() {
    onChange()
    if !isShown { release(true) }
  }

  func end(_ why: OverlayEnd) {
    // first, so an overlay that goes now does not let the old page's wait go on
    if why != .lostKey { release(false) }
    for overlay in all { overlay.ended(why) }
  }

  func resized() { for overlay in all { overlay.resized() } }
  func tab(_ event: NSEvent) -> Bool { top?.tab(event) ?? false }
  func refusesKey(_ event: NSEvent) -> Bool { top?.refusesKey(event) ?? false }

  /// Keys and Tab go to one overlay only: the shown one that no other shown one lies over.
  private var top: (any MacOverlay)? { all.first { $0.isShown && isClear($0) } }

  func isClear(_ overlay: any MacOverlay) -> Bool {
    guard let siblings = overlay.view.superview?.subviews, let at = siblings.firstIndex(of: overlay.view) else { return true }
    return !all.contains { $0 !== overlay && $0.isShown && siblings[(at + 1)...].contains($0.view) }
  }

  /// Calls `run(true)` once nothing lies over the window: now, or when the last overlay goes. `run(false)`: what it was for is gone.
  func whenClear(_ run: @escaping @MainActor (Bool) -> Void) {
    if isShown { waiting.append(run) } else { run(true) }
  }

  private func release(_ clear: Bool) {
    let now = waiting
    waiting = []
    for run in now { run(clear) }
  }
}
