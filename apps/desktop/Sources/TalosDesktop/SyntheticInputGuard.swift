import AppKit
import Foundation
import SwiftTerm
import TalosDesktopCore
import WebKit

/// The AppKit side of `SyntheticInput` (docs/SECURITY.md "An agent in Talos"): what an event's origin is, how the Talos window tells its
/// page, and which native windows and views drop a synthetic event outright (prompt windows, every terminal view). The rules are in
/// Core; this file only reads events and wires them.
enum SyntheticInputGuard {
  /// The token Talos put on an event it posted for an agent (0: not one of ours).
  static func token(of event: NSEvent) -> Int64 { event.cgEvent?.getIntegerValueField(.eventSourceUserData) ?? 0 }

  /// Whether the change being handled now is the screen tool's: its event carries our token, or one of ours still awaits its answer.
  @MainActor
  static func isScreenTool(_ event: NSEvent? = NSApp?.currentEvent, flight: SyntheticInput.Flight = SyntheticInput.flight) -> Bool {
    flight.active || event.map { token(of: $0) != 0 } == true
  }

  /// The origin of an event: its CGEvent's source and token, and whether an event of ours still awaits its answer. An event with no
  /// CGEvent is synthetic (hardware events always have one).
  static func origin(of event: NSEvent, flight: SyntheticInput.Flight = SyntheticInput.flight) -> SyntheticInput.Origin {
    let cg = event.cgEvent
    return SyntheticInput.classify(
      sourcePid: cg?.getIntegerValueField(.eventSourceUnixProcessID), sourceStateId: cg?.getIntegerValueField(.eventSourceStateID),
      userData: cg?.getIntegerValueField(.eventSourceUserData), postedByThisProcessNow: flight.active)
  }

  /// The events a page stamp is made for (the ones that can press a button), named as the page script knows them. nil: not one.
  static func stampName(_ t: NSEvent.EventType) -> String? {
    switch t {
    case .leftMouseDown: return "leftMouseDown"
    case .leftMouseUp: return "leftMouseUp"
    case .rightMouseDown: return "rightMouseDown"
    case .rightMouseUp: return "rightMouseUp"
    case .otherMouseDown: return "otherMouseDown"
    case .otherMouseUp: return "otherMouseUp"
    case .keyDown: return "keyDown"
    case .keyUp: return "keyUp"
    default: return nil
    }
  }

  /// The events of a posted request that a window answers (`ScreenInputEvent.answers`): a release, a key-up, a scroll.
  static func isAnswerType(_ t: NSEvent.EventType) -> Bool {
    switch t {
    case .leftMouseUp, .rightMouseUp, .otherMouseUp, .keyUp, .scrollWheel: return true
    default: return false
    }
  }

  static var world: WKContentWorld { WKContentWorld.world(name: ProtectedInputScript.worldName) }

  /// Adds the page script and its answer handler to a web view's configuration.
  static func install(in cfg: WKWebViewConfiguration, flight: SyntheticInput.Flight = SyntheticInput.flight) {
    let w = world
    cfg.userContentController.addUserScript(
      WKUserScript(source: ProtectedInputScript.source, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: w))
    cfg.userContentController.addScriptMessageHandler(DropCounter(flight: flight), contentWorld: w, name: ProtectedInputScript.handlerName)
  }

  /// Tells the page who sent the next event, before the event is delivered. The message and the event go to the web process in this
  /// order (one connection); if the message cannot be sent the page holds no fresh stamp for the event and refuses it.
  @MainActor
  static func stamp(_ wv: WKWebView?, _ origin: SyntheticInput.Origin, _ type: String, token: Int64 = 0, keyCode: UInt16 = 0) {
    let kind = origin == .human ? "human" : "synthetic"
    // every value is a fixed name or a number, never text from outside
    wv?.evaluateJavaScript(
      "window.__talosGuardStamp && window.__talosGuardStamp('\(kind)','\(type)',\(token),\(keyCode))", in: nil, in: world
    ) { _ in }
  }

  /// Asks the page to answer `token` once the event just delivered has run through its handlers (the page tells the app, after any
  /// drop it reported for that token).
  @MainActor
  static func ack(_ wv: WKWebView?, token: Int64) {
    wv?.evaluateJavaScript("window.__talosGuardAck && window.__talosGuardAck(\(token))", in: nil, in: world) { _ in }
  }

  /// A native window that answers prompts: the popup, a sheet, an alert or open panel, anything while a modal session runs.
  @MainActor
  static func isPromptWindow(_ w: NSWindow?) -> Bool {
    guard let w else { return false }
    return w is LocalOwnerWindow || w is NeedsYouPanel || w is PairingPanel || w is RemoteShellPanel || w.isSheet || w.sheetParent != nil || w is NSPanel && w.worksWhenModal
      || NSApp.modalWindow != nil
  }

  /// A terminal view takes the event: the key goes to the first responder, a mouse event to the view under the pointer. Every terminal
  /// in Talos is a SwiftTerm `TerminalView` (the agent's pane, the owner's shell, the sign-in pane), and each answers on-pane prompts
  /// or runs commands as the owner.
  @MainActor
  static func isTerminalTarget(_ event: NSEvent, in window: NSWindow? = nil) -> Bool {
    guard let w = window ?? event.window else { return false }
    switch event.type {
    case .keyDown, .keyUp: return w.firstResponder is TerminalView || w.firstResponder is TerminalRevealButton
    default:
      var v = w.contentView?.superview?.hitTest(event.locationInWindow)
      while let x = v {
        if x is TerminalView || x is TerminalRevealButton { return true }
        v = x.superview
      }
      return false
    }
  }

  /// Decides one mouse or key event for the whole app. false: drop it. A synthetic event aimed at a prompt window or a terminal is
  /// dropped and reported against its token; an event of ours aimed at any other native window is answered ("handled") as it is let
  /// through. Events for the Talos web page are answered by the page (`WebNSWindow`).
  @MainActor
  static func admit(_ event: NSEvent, flight: SyntheticInput.Flight = SyntheticInput.flight) -> Bool {
    let t = token(of: event)
    // nothing the screen tool posts reaches the window while the app's own box (`MacAskPanel`) is up in it
    let box = MacAskPanel.shared
    if box.isShown, box.view.window === event.window, t != 0 || flight.active {
      flight.drop(t)
      return false
    }
    if (isPromptWindow(event.window) || isTerminalTarget(event)) && origin(of: event, flight: flight) == .synthetic && !isMarkedPost(event) {
      flight.drop(t)
      return false
    }
    if t != 0, isAnswerType(event.type), !(event.window is WebNSWindow) { flight.handled(t) }
    return true
  }

  /// The window without a server takes a posted event on a control of its settings part that carries the mark (`PostedOK`).
  @MainActor
  private static func isMarkedPost(_ event: NSEvent) -> Bool {
    guard let w = event.window as? LocalOwnerWindow, !isTerminalTarget(event) else { return false }
    return PostedOK.takes(event, in: w)
  }

  /// The same drop, for a window's own `sendEvent` (the monitor is the first line, this is the second): a synthetic event aimed at a
  /// terminal view goes no further. false: drop it.
  @MainActor
  static func admitAtTerminal(_ event: NSEvent, in window: NSWindow, flight: SyntheticInput.Flight = SyntheticInput.flight) -> Bool {
    guard stampName(event.type) != nil, isTerminalTarget(event, in: window), origin(of: event, flight: flight) == .synthetic else { return true }
    flight.drop(token(of: event))
    return false
  }

  private nonisolated(unsafe) static var monitor: Any?

  /// An AppKit local monitor sees every event the app dispatches, modal sessions included, before any window does.
  @MainActor
  static func installMonitor() {
    guard monitor == nil else { return }
    let mask: NSEvent.EventTypeMask = [
      .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp, .keyDown, .keyUp, .scrollWheel,
      .flagsChanged,  // only for `QuitHoldController`, which has to see ⌘ let go
    ]
    // AppKit calls a local monitor on the main thread; the event is handed through an unchecked box only to satisfy the checker
    monitor = NSEvent.addLocalMonitorForEvents(matching: mask) { event in
      nonisolated(unsafe) let e = event
      return MainActor.assumeIsolated { passes(e) } ? e : nil
    }
  }

  /// The key whose press closed Settings or the box, until it is let go.
  @MainActor private static var spent: UInt16?
  /// The event being handled now; a test gives its own.
  @MainActor static var currentEvent: () -> NSEvent? = { NSApp?.currentEvent }

  /// Settings or the box is closing: if a key press does it, that key's repeats are not passed on to what is under it.
  @MainActor
  static func spendKey() {
    if let e = currentEvent(), e.type == .keyDown { spent = e.keyCode }
  }

  /// What the monitor does with an event; false drops it. Only repeats are dropped for a spent key, so a release that never arrives blocks nothing.
  @MainActor
  static func passes(_ e: NSEvent) -> Bool {
    if e.type == .keyDown, e.isARepeat {
      if e.keyCode == spent { return false }
    } else if e.type == .keyDown || e.type == .keyUp && e.keyCode == spent {
      spent = nil
    }
    // the guard first: a ⌘Q it drops never counts toward a quit
    return (e.type == .flagsChanged || admit(e, flight: SyntheticInput.flight)) && !QuitHoldController.shared.takes(e)
  }
}

/// What the page script tells the app: an answer for a token, an event it cancelled (with the token of the stamp it held), or a person's
/// press on a marked control, which goes to the window the page is in (a page that was replaced is in none).
final class DropCounter: NSObject, WKScriptMessageHandlerWithReply {
  private let flight: SyntheticInput.Flight
  init(flight: SyntheticInput.Flight) { self.flight = flight }
  func userContentController(
    _ c: WKUserContentController, didReceive message: WKScriptMessage,
    replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
  ) {
    var request: String?
    var answersLater = false
    defer { if !answersLater { replyHandler(request, nil) } }
    guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any] else { return }
    func int(_ k: String) -> Int64 { (body[k] as? NSNumber)?.int64Value ?? 0 }
    let window = message.webView?.window as? WebNSWindow
    if let key = (body["asked"] as? String).flatMap(MacSettingKey.init(rawValue:)) {
      if key.needsPress || key == .keepAwakeOnAC { window?.askedFor(key) }
    } else if let key = body["setting"] as? String {
      if let k = MacSettingKey(rawValue: key), k.needsPress || k == .keepAwakeOnAC { window?.settingPressed(k) }
      if key == MacSettingsNativeRow.joinServer.rawValue { window?.joinPressed() }
      if key == "schedule_control", window?.takeScheduleControlPress() == true { WebController.shared.openScheduleControl(message) }
      if let job = ScheduledJobPress(mark: key), window?.takeScheduledJobPress(job) == true {
        answersLater = true
        WebController.shared.scheduledJob(job, message) { replyHandler($0, nil) }
      }
    } else if let id = body["copy"] as? String {
      request = window?.copyPressed(id)
    } else if body["aimed"] != nil {
      window?.settingAimedAt()
    } else if body["ack"] != nil { flight.handled(int("ack")) } else if body["dropped"] != nil { flight.drop(int("token")) }
  }
}

extension SafeTerminalView {
  /// Whether a mouse or key event is the owner's own: a terminal takes nothing else.
  func permits(_ event: NSEvent) -> Bool {
    if SyntheticInputGuard.origin(of: event) == .human { return true }
    SyntheticInput.flight.drop(SyntheticInputGuard.token(of: event))
    return false
  }
}

/// Notification observers that end with their owner.
final class ObserverBag: @unchecked Sendable {
  var tokens: [NSObjectProtocol] = []
  deinit { for t in tokens { NotificationCenter.default.removeObserver(t) } }
}

/// The Talos window. Every key event passes `intercept` first, so a key the page's own screen owns (Ctrl+1 … Ctrl+9 on the Terminal
/// screen, typed into the embedded terminal) never reaches the terminal, which would send it to the session as a control byte.
/// The hook decides narrowly and returns false for everything else, which then goes the usual way.
final class WebNSWindow: NSWindow {
  var intercept: ((NSEvent) -> Bool)?
  /// Called with the origin, name, token and key code of every mouse press or key event aimed at the page, before it is delivered there.
  var stamp: ((SyntheticInput.Origin, String, Int64, UInt16) -> Void)?
  /// Called after an event of ours (it has a token) was delivered, for the events a request waits on.
  var answer: ((Int64) -> Void)?

  /// When a person last clicked (the release) or pressed Return or Space in this window, while it was the key window. Written by
  /// `sendEvent` below and nowhere else, from an event's own origin (`SyntheticInput`); `private`, so no message, page script or other
  /// code can set it. The run channel spends it with `takeHumanActivation()`: one click or key vouches for one thing.
  private var activation = HumanActivation()
  /// The clock the stamp is taken on: monotonic, and it counts sleep. Tests move it (`setActivationClockForTest`).
  private var activationClock: () -> Double = Monotonic.now
  /// When the app last became active or this window last became key, on `activationClock`: a press this soon after is the click that brought
  /// the window forward, not a person pressing a button in it (`PaneRun.activationSettleSeconds`). Written by the two notifications below.
  private var lastBroughtForwardAt: Double?
  private let observers = ObserverBag()

  override init(contentRect: NSRect, styleMask style: NSWindow.StyleMask, backing: NSWindow.BackingStoreType, defer flag: Bool) {
    super.init(contentRect: contentRect, styleMask: style, backing: backing, defer: flag)
    let nc = NotificationCenter.default
    let note: (Notification) -> Void = { [weak self] _ in MainActor.assumeIsolated { self?.lastBroughtForwardAt = self?.activationClock() } }
    observers.tokens = [
      nc.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: nil, using: note),
      nc.addObserver(forName: NSWindow.didBecomeKeyNotification, object: self, queue: nil, using: note),
    ]
  }

  /// Whether the mouse press that is down now began in the key window. The click that only brings this window to the front does not
  /// count: it was not aimed at anything in the window.
  private var pressBeganInKeyWindow = false
  private var fileDrag: NSEvent?

  /// A drag consumes the press. Its release cannot stand in for another action on the page.
  func takeFileDrag() -> NSEvent? {
    guard pressBeganInKeyWindow, isKeyForActivation(), let event = fileDrag, NSEvent.pressedMouseButtons & 1 != 0 else { return nil }
    fileDrag = nil
    pressBeganInKeyWindow = false
    settingAimedAt()
    return event
  }

  /// Return, the numeric pad's Enter and Space: the keys that press a focused button.
  private static let activationKeys: Set<UInt16> = [36, 76, 49]

  /// Spends the stamp: true when a person's click or Return/Space reached this window no more than `PaneRun.clickSeconds` ago and no
  /// earlier call has used it.
  func takeHumanActivation() -> Bool {
    guard activation.take(now: activationClock()) else { return false }
    settingsPress.began()
    return true
  }

  /// The press on a row of one Settings: a stamp of its own (`SettingsPress`), so neither it nor a Run's can stand in for the other.
  private var settingsPress = SettingsPress()

  /// A release or key on a marked control vouches for no Run.
  func settingAimedAt() { activation = HumanActivation() }

  /// From the page script only: a person's press began and ended on the row of `key`.
  func settingPressed(_ key: MacSettingKey) {
    settingAimedAt()
    settingsPress.pressed(key)
  }

  /// Spends the press: true when a person pressed the row of `key` no more than `PaneRun.clickSeconds` ago, in this window while it was
  /// key (and it still is), and nothing has used that press yet.
  func takeSettingPress(_ key: MacSettingKey) -> Bool {
    let pressed = settingsPress.take(key, now: activationClock())
    return pressed && isKeyForActivation()
  }

  /// The row of a trusted click that was no press (`asked` from the page script), for two seconds and one look.
  private var asked: (key: MacSettingKey, at: Double)?
  func askedFor(_ key: MacSettingKey) { asked = (key, activationClock()) }
  func takeAsked(_ key: MacSettingKey) -> Bool {
    defer { asked = nil }
    guard let asked, asked.key == key, activationClock() - asked.at <= 2 else { return false }
    return isKeyForActivation()
  }

  /// Only the native cover button calls this. A press cannot carry across tabs or be used for Run.
  func terminalPress(_ button: TerminalRevealButton, event: NSEvent) -> Bool {
    guard button.window === self, !button.isHiddenOrHasHiddenAncestor, isKeyForActivation(),
      SyntheticInputGuard.origin(of: event) == .human else { settingsPress.began(); return false }
    let now = activationClock()
    switch event.type {
    case .leftMouseDown:
      guard lastBroughtForwardAt.map({ now - $0 > PaneRun.activationSettleSeconds }) ?? true else { return false }
      settingAimedAt()
      settingsPress.terminalDown(button.tag, at: now)
      return false
    case .leftMouseUp:
      return settingsPress.takeTerminal(button.tag, now: now) && button.bounds.contains(button.convert(event.locationInWindow, from: nil))
    case .keyDown:
      guard firstResponder === button, !event.isARepeat, Self.activationKeys.contains(event.keyCode) else { return false }
      settingAimedAt()
      settingsPress.terminalDown(button.tag, at: now)
      return settingsPress.takeTerminal(button.tag, now: now)
    default: return false
    }
  }

  /// The page's "Use another server…" (Banners.tsx): a press of its own too.
  func joinPressed() {
    settingAimedAt()
    settingsPress.pressed(.joinServer as MacSettingsNativeRow)
  }
  func takeJoinPress() -> Bool {
    let pressed = settingsPress.take(.joinServer as MacSettingsNativeRow, now: activationClock())
    return pressed && isKeyForActivation()
  }

  func takeScheduleControlPress() -> Bool {
    settingAimedAt()
    return settingsPress.takeScheduleControl(now: activationClock()) && isKeyForActivation()
  }

  func takeScheduledJobPress(_ job: ScheduledJobPress) -> Bool {
    settingAimedAt()
    return settingsPress.take(job, now: activationClock()) && isKeyForActivation()
  }

  func copyPressed(_ id: String) -> String? {
    settingAimedAt()
    return settingsPress.pressed(copy: id)
  }
  func takeCopyPress(_ id: String, request: String) -> Bool {
    let pressed = settingsPress.take(copy: id, request: request, now: activationClock())
    return pressed && isKeyForActivation()
  }

  #if DEBUG
    private var keyOverride: (() -> Bool)?
    func setActivationClockForTest(_ c: @escaping () -> Double) { activationClock = c }
    func setActivationKeyForTest(_ k: @escaping () -> Bool) { keyOverride = k }
  #endif

  /// Called for a key press on its way to a view; true: it was handled.
  var tabbed: ((NSEvent) -> Bool)?
  /// The person's last Tab in the page, for `mac_settings_open` with `enter`: spent by the first one, and gone after a second or another key.
  private var lastTab: (event: NSEvent, at: Double)?
  func takeTab() -> NSEvent? {
    defer { lastTab = nil }
    guard let tab = lastTab, isKeyForActivation(), activationClock() - tab.at <= 1 else { return nil }
    return tab.event
  }

  private func isKeyForActivation() -> Bool {
    #if DEBUG
      if let k = keyOverride { return k() }
    #endif
    return isKeyWindow
  }

  /// Whether the event is aimed at the page: for a key, the first responder is the web view (or inside it); for a mouse event, the view
  /// under the pointer is. The native terminal pane and its tab strip are laid over the web view and do not count: Return in a shell is
  /// not a person pressing Run. Nor does the part of Settings this app draws there. In a `TalosContentView` the walk ends at the page: the views
  /// beside it are this app's own, not the page.
  private func isAimedAtThePage(_ event: NSEvent) -> Bool {
    if isAimedAtTheMacsPart(event) { return false }
    guard let content = contentView else { return false }
    let page = pageView
    var v: NSView? = [.keyDown, .keyUp].contains(event.type) ? firstResponder as? NSView : content.superview?.hitTest(event.locationInWindow)
    while let x = v {
      if x is TerminalView || x is WindowBackgroundView { return false }
      if x === page { return true }
      v = x.superview
    }
    return false
  }

  /// The page: what the content view holds at the bottom, or the content view itself where the window has no container.
  private var pageView: NSView? { (contentView as? TalosContentView)?.page ?? contentView }

  /// Whether the event is for the part of Settings this app draws over the page (`MacSettingsPartView`): the key goes to something in it, or the
  /// pointer is on it. Such an event is no press on the page.
  private func isAimedAtTheMacsPart(_ event: NSEvent) -> Bool {
    var r: NSResponder?
    switch event.type {
    case .keyDown, .keyUp: r = firstResponder
    default: r = contentView?.superview?.hitTest(event.locationInWindow)
    }
    return isInTheMacsPart(r)
  }

  private func isInTheMacsPart(_ responder: NSResponder?) -> Bool {
    var r = responder
    while let x = r, x !== self {
      if x is MacSettingsPartView { return true }
      r = (x as? NSView)?.superview ?? x.nextResponder
    }
    return false
  }

  private func recordActivation() {
    activation.record(at: activationClock())
    settingsPress.reached(at: activationClock())
  }

  private func noteHumanActivation(_ event: NSEvent) {
    if event.type == .leftMouseDown || event.type == .leftMouseUp || event.type == .leftMouseDragged { fileDrag = nil }
    if event.type == .leftMouseDown || (event.type == .keyDown && !event.isARepeat) { settingsPress.began() }
    if event.type == .leftMouseDown || event.type == .keyDown { lastTab = nil }
    guard SyntheticInputGuard.origin(of: event) == .human, isAimedAtThePage(event) else {
      if event.type == .leftMouseDown || event.type == .leftMouseUp { pressBeganInKeyWindow = false }
      return
    }
    switch event.type {
    case .leftMouseDown:
      // in a window that is key, and that did not become key (or whose app did not become active) a moment ago
      let settled = lastBroughtForwardAt.map { activationClock() - $0 > PaneRun.activationSettleSeconds } ?? true
      pressBeganInKeyWindow = isKeyForActivation() && settled
    case .leftMouseDragged:
      if pressBeganInKeyWindow { fileDrag = event }
    case .leftMouseUp:
      let counts = pressBeganInKeyWindow
      pressBeganInKeyWindow = false
      if counts { recordActivation() }
    case .keyDown:
      if event.keyCode == MacSettingsPanel.tabKey { lastTab = (event, activationClock()) }
      if !event.isARepeat, Self.activationKeys.contains(event.keyCode), isKeyForActivation() { recordActivation() }
    case .keyUp:
      if event.keyCode == 49, isKeyForActivation() { settingsPress.released(at: activationClock()) }
    default: break
    }
  }

  override func sendEvent(_ event: NSEvent) {
    guard SyntheticInputGuard.admitAtTerminal(event, in: self) else { return }
    noteHumanActivation(event)
    if event.type == .keyDown, intercept?(event) == true { return }
    // The page learns who sent the event first; with no way to tell, the page is told "synthetic" (fail closed).
    let t = SyntheticInputGuard.token(of: event)
    if let name = SyntheticInputGuard.stampName(event.type), isAimedAtThePage(event) {
      let code: UInt16 = (event.type == .keyDown || event.type == .keyUp) ? event.keyCode : 0
      stamp?(SyntheticInputGuard.origin(of: event), name, t, code)
    }
    if event.type == .keyDown, tabbed?(event) == true { return }
    super.sendEvent(event)
    if t != 0, SyntheticInputGuard.isAnswerType(event.type) { answer?(t) }
  }

  /// While the app's box (`MacAskPanel`) is up the keyboard stays in it: nothing else takes it away, the page's own asking included.
  override func makeFirstResponder(_ responder: NSResponder?) -> Bool {
    let box = MacAskPanel.shared
    if box.isShown, box.view.window === self, (responder as? NSView)?.isDescendant(of: box.view) != true { return false }
    return super.makeFirstResponder(responder)
  }

  // Past the page's last control, or back past its first, the page begins again: AppKit would go to the part over it, whose way in is the
  // page's own stop there (MacSettingsTab.swift).
  override func selectKeyView(following view: NSView) { keepingToThePage { super.selectKeyView(following: view) } }
  override func selectKeyView(preceding view: NSView) { keepingToThePage { super.selectKeyView(preceding: view) } }
  private func keepingToThePage(_ go: () -> Void) {
    let wasInThePart = isInTheMacsPart(firstResponder)
    go()
    if !wasInThePart, isInTheMacsPart(firstResponder) { makeFirstResponder(pageView) }
  }
}

extension WebController {
  /// Every mouse press and key event aimed at the page is stamped on it first, and an event of ours is answered after it
  /// (`WebNSWindow.sendEvent`).
  func wireInputStamps(_ w: WebNSWindow) {
    w.stamp = { [weak self] origin, name, token, code in SyntheticInputGuard.stamp(self?.webView, origin, name, token: token, keyCode: code) }
    w.answer = { [weak self] token in SyntheticInputGuard.ack(self?.webView, token: token) }
  }
}
