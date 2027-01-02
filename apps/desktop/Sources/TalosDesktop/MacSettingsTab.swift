import AppKit
import TalosDesktopCore
import WebKit

/// The Tab key and the part of Settings this app draws over the page. The page and the part are two worlds of controls, so AppKit's own loop
/// would reach the part only after the page's last control, in an order of its own. Instead the page has one
/// stop where the part lies (`[data-mac-native]`): Tab onto it goes on into the part (`mac_settings_open` with `enter`), and Tab past the part's end goes back to that stop and on from there.
extension MacSettingsPanel {
  static let tabKey: UInt16 = 48

  /// Tab or Shift-Tab with nothing else held: true for back.
  static func tabsBack(_ event: NSEvent) -> Bool? {
    guard event.type == .keyDown, event.keyCode == tabKey else { return nil }
    let held = event.modifierFlags.intersection([.command, .control, .option, .shift])
    return held.isEmpty ? false : held == .shift ? true : nil
  }

  /// Tab from the page: to the part's first control, or its last on the way back. `event` is the person's own key.
  func enter(_ event: NSEvent) {
    guard isShown, let back = Self.tabsBack(event) else { return }
    entered()
    let stops = view.stops
    guard let first = back ? stops.last : stops.first else { return leave(event) }  // nothing in it takes the keyboard now
    focus(first)
  }

  /// Tab while the part has the keyboard: true when it was handled here. Past the last control (or back past the first) the page goes on.
  /// The control is chosen here: a key no control wants ends at the part (`keyDown`), so AppKit never moves on from a button by itself.
  func tab(_ event: NSEvent) -> Bool {
    guard isShown, view.holdsKeyboard || lostStop, ShortcutRecording.shared.slot == nil, let back = Self.tabsBack(event) else { return false }
    let stops = view.stops
    let next = view.stop.flatMap(stops.firstIndex).map { back ? $0 - 1 : $0 + 1 } ?? (back ? stops.count - 1 : 0)
    if stops.indices.contains(next) { focus(stops[next]) } else { leave(event) }
    return true
  }

  /// The control that had the keyboard went away under it, as Stop does for its question: the part's first one is next, not the page's.
  private var lostStop: Bool {
    guard tabbedIn, let w = view.window else { return false }
    return w.firstResponder === w || (w.firstResponder as? NSView).map { $0.window !== w } == true
  }

  private func focus(_ stop: NSView) {
    guard view.window?.makeFirstResponder(stop) == true else { return }
    tabbedIn = true
    stop.scrollToVisible(stop.bounds)
  }

  private func leave(_ event: NSEvent) {
    tabbedIn = false
    view.window?.makeFirstResponder(nil)
    onLeave?(event)
  }
}

extension MacSettingsPartView {
  /// The control that has the keyboard, nil when none in the part does. A text box types through the window's editor.
  var stop: NSView? {
    guard holdsKeyboard else { return nil }
    if let editor = window?.firstResponder as? NSTextView, editor.isFieldEditor { return editor.delegate as? NSView }
    return window?.firstResponder as? NSView
  }

  /// Space or Return that the control with the keyboard did not take itself. SwiftUI's buttons never do: they wait for the window to send
  /// `performClick`, and a key for the part ends before the window. The control hears it here, within this very key event, so the press proves
  /// itself as any press of a button does (`notePress`). The keys that count are the ones that prove a press.
  func press(_ event: NSEvent) {
    let kind = SuperviseAgentHost.pressKind(event), click = #selector(NSButton.performClick(_:))
    guard admits(event), kind == .spaceKeyDown || kind == .returnKeyDown, event.modifierFlags.isDisjoint(with: [.command, .control, .option, .shift]) else { return }
    var r = window?.firstResponder
    while let x = r, x !== self, !(x is NSText) {
      if x.responds(to: click) {
        x.perform(click, with: self)
        return
      }
      r = x.nextResponder
    }
  }

  /// Every control the keyboard can go to now, in the order one sees them. What does not scroll stands above what does: inside the page SwiftUI
  /// gives its fixed buttons a place measured from the window's corner, so they cannot be compared.
  var stops: [NSView] {
    guard let held else { return [] }
    // With "Keyboard navigation" off a real control says no to the Tab key and yes to the keyboard: the page's own buttons ignore that switch too.
    // Any other view that takes the keyboard is SwiftUI's own, around them all or, from macOS 26 on, a second one on a control with a `KeyStop`.
    // A scroll bar shows nothing then.
    func takes(_ v: NSView) -> Bool {
      if v is KeyStop.Place { return v.canBecomeKeyView }
      guard let c = v as? NSControl, !(c is NSScroller) else { return false }
      return c.canBecomeKeyView || c.isEnabled && c.acceptsFirstResponder && !c.isHiddenOrHasHiddenAncestor
    }
    func all(_ v: NSView) -> [NSView] { takes(v) ? [v] : v.subviews.flatMap(all) }
    let found = held.subviews.flatMap(all)
    return [found.filter { $0.enclosingScrollView == nil }, found.filter { $0.enclosingScrollView != nil }].flatMap { some in
      MacSettingsPlace.asSeen(some.map(place)).map { some[$0] }
    }
  }

  /// Where it is in the drawing, from the top, before anything was scrolled: what is scrolled away does not come before the buttons above it.
  func place(of v: NSView) -> CGRect {
    v.convert(v.bounds, to: held).offsetBy(dx: 0, dy: v.enclosingScrollView?.contentView.bounds.minY ?? 0)
  }
}

extension MacSettingsPartView {
  /// Tab in Settings over the whole window: from control to control and round again, never to what lies under it. true: handled here.
  func goRound(_ event: NSEvent) -> Bool {
    guard let back = MacSettingsPanel.tabsBack(event), ShortcutRecording.shared.slot == nil else { return false }
    let stops = self.stops
    guard !stops.isEmpty else { return true }
    let next = stop.flatMap(stops.firstIndex).map { back ? $0 - 1 : $0 + 1 } ?? (back ? -1 : 0)
    let to = stops[(next + stops.count) % stops.count]
    if window?.makeFirstResponder(to) == true { to.scrollToVisible(to.bounds) }
    return true
  }
}

extension WebController {
  /// The person tabbed out of the part: the page's stop there takes the keyboard, and the same key goes on from it.
  func leaveMacPart(_ event: NSEvent) {
    guard let wv = webView else { return }
    wv.evaluateJavaScript("document.querySelector('[data-mac-native]')?.focus({ preventScroll: true })", in: nil, in: SyntheticInputGuard.world) { [weak self] _ in
      guard let self, wv === self.webView, let w = self.window, w.firstResponder === w || w.firstResponder === wv else { return }  // a click went somewhere meanwhile
      w.makeFirstResponder(wv)
      wv.keyDown(with: event)
    }
  }
}
