import AppKit
import SwiftUI
import TalosDesktopCore

/// Settings over the whole Talos window: this app's five tabs, where the page can't show This Mac. It is laid over whatever the window
/// shows and stays until the person leaves it: a page that comes back, reloads or signs out does not take it away. A view of the same kind
/// as the part inside the page, so a click or key on it is no press on the page.
@MainActor
final class SettingsCover: MacOverlay {
  static let shared = SettingsCover(web: .shared)

  private let web: WebController
  private(set) lazy var box: MacSettingsPartView = {
    let box = MacSettingsPartView(takesPress: { [weak self] in self?.takesPress ?? false })
    box.setAccessibilityIdentifier("mac-settings-cover")
    box.setAccessibilityLabel(MacSettingsText.title)
    box.setAccessibilityModal(true)
    box.takesKeyboard = true
    return box
  }()
  var view: NSView { box }
  var isShown: Bool { box.superview != nil }
  var now: () -> Double = Monotonic.now
  /// Tests fake a sheet: a real one would put the window on screen.
  var hasSheet: (NSWindow) -> Bool = { $0.attachedSheet != nil }
  private var quietUntil = 0.0
  private var host: NSView?
  private weak var model: SupervisorController?
  private var closes: NSObjectProtocol?
  private var keys: Any?
  /// It came up while the page was loading or out of reach.
  private var cameWhileAway = false

  init(web: WebController) { self.web = web }

  /// Half a second of no presses after it appeared: a finger already on its way to something else lands nowhere.
  private var takesPress: Bool { now() >= quietUntil && box.window?.inLiveResize != true }

  func open(_ tab: SettingsNavigator.Tab?, model: SupervisorController?, in window: NSWindow?) {
    if let tab { SettingsNavigator.shared.selected = tab }
    guard let window else { return }
    if let model, host == nil {
      self.model = model
      let view = NSHostingView(rootView: SettingsView(model: model).environment(\.keyStops, true))
      view.sizingOptions = []  // the window decides the size, never the content
      host = view
      box.hold(view)
    }
    cameWhileAway = web.hasRelay && (web.pageState == .loading || web.pageState == .unreachable)
    lay(in: window)
  }

  /// Also moves it, with what it holds, to the window that took the old one's place.
  func lay(in window: NSWindow) {
    guard let stage = window.contentView as? TalosContentView, box.superview !== stage else { return }
    unwatch()
    box.frame = stage.bounds
    box.autoresizingMask = [.width, .height]
    stage.lay(box)
    quietUntil = now() + MacSettingsPlace.pause
    closes = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: nil) { [weak self] _ in
      MainActor.assumeIsolated { self?.close() }
    }
    // the window with the page hands its keys to the overlays itself (`interceptKey`, `tabbed`); the others have no such hook
    keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      guard let self, event.window === box.window, !(event.window is WebNSWindow) else { return event }
      return refusesKey(event) || tab(event) ? nil : event
    }
    web.overlays.add(self)
    MacAskPanel.shared.end()  // never a box under this one, to be answered unseen
    window.makeFirstResponder(box)  // never the page's: no key goes to what lies under it
    web.overlays.changed()
  }

  /// `byPerson`: by a press of the person's. Closed by itself while a text box is being typed in, the keyboard goes nowhere.
  func close(byPerson: Bool = false) {
    guard isShown else { return }
    SyntheticInputGuard.spendKey()
    unwatch()
    let window = box.window, goesBack = box.holdsKeyboard && (byPerson || !(box.window?.firstResponder is NSText))
    ShortcutRecording.shared.slot = nil
    model?.typed.forgetTokens()  // a token does not outlive Settings; the other typed words stay
    box.removeFromSuperview()
    host?.removeFromSuperview()
    host = nil
    web.overlays.changed()
    // the keyboard, and VoiceOver with it, goes back to the page
    if goesBack, !web.overlays.isShown, let window { window.makeFirstResponder((window.contentView as? TalosContentView)?.page) }
  }

  /// Closes it for something the person asked to see under it: once no sheet of Settings is open.
  func leave() { whenFree(box.window) { [weak self] in self?.close(byPerson: true) } }

  private func unwatch() {
    if let closes { NotificationCenter.default.removeObserver(closes) }
    if let keys { NSEvent.removeMonitor(keys) }
    (closes, keys) = (nil, nil)
  }

  /// Only closing the window takes it away: whatever becomes of the page under it does not.
  func ended(_ why: OverlayEnd) { if why == .hidden { close() } }
  func resized() {}
  func tab(_ event: NSEvent) -> Bool { box.goRound(event) }

  /// Escape goes back. Return, Enter and Space wait as clicks do.
  func refusesKey(_ event: NSEvent) -> Bool {
    guard event.type == .keyDown, let window = box.window, !hasSheet(window) else { return false }
    if event.keyCode == 53, event.modifierFlags.isDisjoint(with: [.command, .control, .option, .shift]), ShortcutRecording.shared.slot == nil {
      close(byPerson: true)
      return true
    }
    return [36, 76, 49].contains(event.keyCode) && !takesPress && !(window.firstResponder is NSText)
  }

  /// Runs `run` now, or, while `window` has a sheet open, once that sheet is gone: a window must not be taken away under one.
  func whenFree(_ window: NSWindow?, _ run: @escaping @MainActor () -> Void) {
    guard let window, hasSheet(window) else { return run() }
    let bag = ObserverBag()
    bag.tokens = [
      NotificationCenter.default.addObserver(forName: NSWindow.didEndSheetNotification, object: window, queue: nil) { [weak self, weak window] _ in
        for token in bag.tokens { NotificationCenter.default.removeObserver(token) }
        bag.tokens = []
        // one turn later, after what the sheet does when it goes
        DispatchQueue.main.async { MainActor.assumeIsolated { self?.whenFree(window, run) } }
      }
    ]
  }

  /// The server changed: with Settings up, it goes to the window there is now.
  func follow() {
    guard isShown else { return }
    if MovedAwayController.shared.moved == nil {
      if web.hasRelay { web.prepare() } else { web.showLocalChat() }
    }
    if let window = web.settingsWindow { lay(in: window) }
  }

  /// The line under the head: why these settings stand here.
  func line(_ web: WebController) -> String {
    if MovedAwayController.shared.moved != nil { return MacSettingsText.thisMacLine }
    guard web.hasRelay else { return MacSettingsText.noServerLine }
    switch web.pageState {
    case .signedOut: return MacSettingsText.signedOutLine
    case .loading: return MacSettingsText.loadingLine
    case .unreachable: return MacSettingsText.unreachableLine
    case .signedIn: return cameWhileAway ? MacSettingsText.backLine : MacSettingsText.thisMacLine
    }
  }
}
