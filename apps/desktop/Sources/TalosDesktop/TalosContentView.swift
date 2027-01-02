import AppKit

/// What the Talos window shows: the page at the bottom, this app's own parts beside it, above it. A part is the page's sibling, never inside
/// it: VoiceOver does not get into a view that lies inside a web view.
final class TalosContentView: NSView {
  /// A new page goes in at the bottom, at full size, and the old one leaves. It gets the keyboard only if the old one had it.
  var page: NSView {
    didSet {
      guard page !== oldValue else { return }
      let hadKeyboard = (window?.firstResponder as? NSView)?.isDescendant(of: oldValue) == true
      fill()
      oldValue.removeFromSuperview()
      if hadKeyboard { window?.makeFirstResponder(page) }
    }
  }

  init(page: NSView) {
    self.page = page
    super.init(frame: page.frame)
    clipsToBounds = true
    fill()
  }
  required init?(coder: NSCoder) { nil }

  /// Measured from the top, as the web view is: a room the page names lies at the same place here.
  override var isFlipped: Bool { true }

  /// Above the page.
  func lay(_ part: NSView) { addSubview(part) }

  private func fill() {
    page.frame = bounds
    page.autoresizingMask = [.width, .height]
    addSubview(page, positioned: .below, relativeTo: nil)
  }
}
