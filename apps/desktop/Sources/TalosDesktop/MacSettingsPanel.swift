import AppKit
import SwiftUI
import TalosDesktopCore

/// The part of one Settings this app draws inside the Talos page: Accounts, Permissions, Setup and "My agent now", laid over the room the page
/// left for it (`MacSettingsDesk.part`). `MacSettingsPlace` has the rules for when it shows and when it takes a press. Hiding keeps the view,
/// so what somebody typed is still there when it comes back.
@MainActor
final class MacSettingsPanel {
  /// What the drawing follows.
  final class Content: ObservableObject {
    @Published var part: MacSettingsPart?
    @Published var row: MacSettingsNativeRow?
    /// Its place is too small for it (`MacPartTooSmall`).
    @Published var tiny = false
  }

  /// How long the row a search result named stays marked.
  private static let marked: Duration = .seconds(3)

  let content = Content()
  private var place = MacSettingsPlace()
  private(set) lazy var view = MacSettingsPartView(takesPress: { [weak self] in self?.takesPress ?? false })
  private weak var model: SupervisorController?
  private var unmark: Task<Void, Never>?
  /// Tests move it.
  var now: () -> Double = Monotonic.now

  var isShown: Bool { view.superview != nil }
  private var resizing: Bool { view.window?.inLiveResize == true }
  private var takesPress: Bool { place.takesPress(now: now(), resizing: resizing) }

  /// Tab went past the part's end: the page goes on with this key.
  var onLeave: ((NSEvent) -> Void)?
  /// Tab brought the keyboard into the part, and has not taken it out again (MacSettingsTab.swift).
  var tabbedIn = false
  /// `applyMacSettings` waits for a sheet of the part to go.
  var waitsForSheet = false
  func entered() { place.entered(now: now()) }
  func resized() { place.resized(now: now()) }

  func show(_ part: MacSettingsPart, row: MacSettingsNativeRow?, in web: NSView, frame: CGRect, tiny: Bool, model: SupervisorController) {
    if self.model !== model {
      self.model = model
      let host = NSHostingView(rootView: MacSettingsPartRoot(content: content, model: model))
      host.sizingOptions = []  // the page's room decides, never the content
      view.hold(host)
    }
    place.show(part, jump: row != nil, now: now())
    if content.part != part { content.part = part }
    if content.tiny != tiny { content.tiny = tiny }
    if let row { mark(row) } else if content.row.map({ $0.section != part.section }) == true { content.row = nil }
    view.appearance = NSAppearance(named: part.look.mode == .dark ? .darkAqua : .aqua)
    view.setAccessibilityLabel(part.section == .agentNow ? "My agent now" : "This Mac, \(part.section.title)")
    // `frame` is the page's own: in a `TalosContentView` the part is the page's sibling, and is placed in the container's measure
    let container = web.superview as? TalosContentView
    let placed = container?.convert(frame, from: web) ?? frame
    if view.frame != placed { view.frame = placed }
    guard view.superview !== container ?? web else { return }
    if let container { container.lay(view) } else { web.addSubview(view) }
    SettingsNavigator.shared.partLaid += 1  // a view that is kept and laid again is not told that it appeared
  }

  /// `noRoom`: see `MacSettingsPlace.hide`.
  func hide(noRoom: Bool = false) {
    place.hide(noRoom: noRoom, now: now())
    guard isShown else { return }
    tabbedIn = false
    // The keyboard goes to nothing, never to the page: a page could hide the part and draw a box that looks like the one that was typed in.
    if let w = view.window, view.holdsKeyboard { w.makeFirstResponder(nil) }
    ShortcutRecording.shared.slot = nil  // a shortcut that waits for its keys waits no more
    view.removeFromSuperview()
  }

  /// Return or Space for a button of the part, too soon after it appeared: the key goes nowhere.
  func refusesKey(_ event: NSEvent) -> Bool {
    guard event.type == .keyDown, isShown, view.holdsKeyboard else { return false }
    return !place.takesKey(
      event.keyCode, repeating: event.isARepeat, typing: view.window?.firstResponder is NSText, now: now(), resizing: resizing)
  }

  private func mark(_ row: MacSettingsNativeRow) {
    content.row = row
    unmark?.cancel()
    unmark = Task { [weak self] in
      try? await Task.sleep(for: Self.marked)
      if !Task.isCancelled { self?.content.row = nil }
    }
  }
}

/// Holds the drawing over the web view, beside it in the window's `TalosContentView`. No click or key that is for the part goes on to the page
/// under it, and while presses do not count yet the part takes them and does nothing with them: a press that began then lands nowhere, also
/// when it is let go later.
final class MacSettingsPartView: NSView {
  private let takesPress: () -> Bool
  /// Asked for each click and key that would reach a control here, after `takesPress`.
  let admits: (NSEvent?) -> Bool
  private(set) var held: NSView?
  /// The box and Settings over the window take the keyboard themselves: VoiceOver goes only where the keyboard is.
  var takesKeyboard = false
  override var acceptsFirstResponder: Bool { takesKeyboard }

  init(takesPress: @escaping () -> Bool, admits: @escaping (NSEvent?) -> Bool = { _ in true }) {
    self.takesPress = takesPress
    self.admits = admits
    super.init(frame: .zero)
    clipsToBounds = true
    setAccessibilityElement(true)
    setAccessibilityRole(.group)
    setAccessibilityIdentifier("mac-settings-part")
  }
  required init?(coder: NSCoder) { nil }

  func hold(_ v: NSView) {
    held?.removeFromSuperview()
    held = v
    v.frame = bounds
    v.autoresizingMask = [.width, .height]
    addSubview(v)
  }

  /// Something in the part has the keyboard. A text box is written in through the window's own editor, which sits inside it.
  var holdsKeyboard: Bool {
    var r: NSResponder? = window?.firstResponder
    while let x = r, x !== window {
      if x === self { return true }
      r = (x as? NSView)?.superview ?? x.nextResponder
    }
    return false
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard !isHidden, bounds.contains(convert(point, from: superview)) else { return nil }
    // scrolling is no press; the click that only brings the window to the front is none either
    let scrolls = NSApp?.currentEvent?.type == .scrollWheel
    guard scrolls || (takesPress() && admits(NSApp?.currentEvent) && window?.isKeyWindow != false) else { return self }
    return super.hitTest(point) ?? self
  }

  // What nothing in the part wanted ends here. An NSView would hand these on up the responder chain.
  override func mouseDown(with event: NSEvent) {}
  override func mouseDragged(with event: NSEvent) {}
  override func mouseUp(with event: NSEvent) {}
  override func rightMouseDown(with event: NSEvent) {}
  override func rightMouseDragged(with event: NSEvent) {}
  override func rightMouseUp(with event: NSEvent) {}
  override func otherMouseDown(with event: NSEvent) {}
  override func otherMouseDragged(with event: NSEvent) {}
  override func otherMouseUp(with event: NSEvent) {}
  override func scrollWheel(with event: NSEvent) {}
  override func magnify(with event: NSEvent) {}
  override func swipe(with event: NSEvent) {}
  override func keyDown(with event: NSEvent) { press(event) }
  override func keyUp(with event: NSEvent) {}
}

private struct MacSettingsPartRoot: View {
  @ObservedObject var content: MacSettingsPanel.Content
  let model: SupervisorController
  var body: some View {
    if let part = content.part {
      Group {
        if content.tiny { MacPartTooSmall(section: part.section) } else if part.section == .agentNow { MacAgentNow(model: model) } else { SettingsView(model: model, part: part.section) }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .environment(\.settingsLook, part.look)
      .environment(\.settingsShownRow, content.row)
    }
  }
}

/// Where the part does not fit: what to do about it.
struct MacPartTooSmall: View {
  let section: MacSettingsSection
  var body: some View {
    SettingsCaption(MacSettingsText.tooSmallHere)
      .multilineTextAlignment(.center).minimumScaleFactor(0.7)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(SP.cream)
  }
}

extension WebController {
  /// Lays the Mac's part over the room the page asked for, or takes it away: nothing asked, the window is hidden, the page is not loaded or
  /// not signed in, a sheet of the page is open, this Mac is signing out, the page's view is in another window (full screen), or the room is
  /// too small or not wholly inside the page, or an overlay lies over the window.
  func applyMacSettings() {
    // a sheet of the part (Join a server) stays with it: the part goes, if it must, once the sheet is gone
    if macPanel.isShown, let window = macPanel.view.window, SettingsCover.shared.hasSheet(window) {
      if !macPanel.waitsForSheet {
        macPanel.waitsForSheet = true
        SettingsCover.shared.whenFree(window) { [weak self] in
          self?.macPanel.waitsForSheet = false
          self?.applyMacSettings()
        }
      }
      return tellCompanion()
    }
    let was = macPanel.isShown
    let enters = macSettings.takeEnter()
    if MacSettingsBridge.isListed(), !overlays.isShown, pageReady, signedIn, !shellPaneBarred, !loadFailed, modalRect == nil || modalIsComposer, let wv = webView, wv.window === window,
      windowVisibleForTest ?? (window?.isVisible == true), let model = SupervisorController.current, var part = macSettings.part
    {
      let whole = MacSettingsPlace.frame(part.rect, of: part.section, in: wv.bounds.size, flipped: wv.isFlipped)
      if let frame = whole ?? MacSettingsPlace.tinyFrame(part.rect, in: wv.bounds.size, flipped: wv.isFlipped) {
        part.row = nil
        macPanel.show(part, row: macSettings.takeRow(), in: wv, frame: frame, tiny: whole == nil, model: model)
        // only with the person's own Tab in the page a moment ago: a page never takes the keyboard into the part by itself
        if enters, let key = (window as? WebNSWindow)?.takeTab() { macPanel.enter(key) }
      } else {
        macPanel.hide(noRoom: true)
      }
    } else {
      macPanel.hide()
      if was, !pageReady || !signedIn { SupervisorController.current?.typed.forgetTokens() }  // with the page that was up
    }
    // the page's terminal and its Terminal pane never lie over the part or under it
    if was != macPanel.isShown {
      applyTerminal()
      applyShellPane()
    }
    tellCompanion()
  }
}
