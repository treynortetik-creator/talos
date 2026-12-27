import AppKit
import Foundation
import OSLog
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// #1487: a real press in the app (the menu's Restart, "My agent now", setup's Start again) starts SDK Main as "the owner at a terminal":
/// the start runs under a pty, so the CLI lifts the owner's own Stop. The press is judged here, from the most recent input event AppKit
/// handed out (`NSApp.currentEvent`; the action has no event of its own), and only the press sites (`PressSite`) call `notePress`. A timer, a web or native-bridge message, an agent-request file and the
/// onboarding wait never do. Like the terminal path this is not a boundary against code running as the same user.
extension SuperviseAgentHost {
  private static let pressLog = Logger(subsystem: "app.talos.desktop", category: "ownerpress")

  /// The press's own event: call it synchronously inside the button's action. `NSApp.currentEvent` is the last event AppKit handed out, not
  /// the one that fired the button (an Accessibility press runs an action with no event of its own), so the event's window must also be
  /// the button's own (`site`): a real click in another Talos window is not this button's press.
  func notePress(_ event: NSEvent? = NSApp?.currentEvent, site: PressSite) {
    let now = pressClock()
    let (pid, state) = event.map(eventSource) ?? (-1, -1)
    let kind = Self.pressKind(event)
    let eventWindow = event?.windowNumber ?? -1
    let proof = OwnerPress.mint(
      kind: kind, age: event.map { now - $0.timestamp } ?? .infinity, sourcePid: pid, sourceStateId: state,
      eventsOfOursInFlight: SyntheticInput.flight.active, eventWindow: eventWindow, place: PressWindows.place(of: site, event: event), now: now)
    ownerPress = proof
    // What the event really was (type, age, source), so one real press shows what the menu and the buttons give:
    // `log stream --predicate 'subsystem == "app.talos.desktop" && category == "ownerpress"'`
    Self.pressLog.notice(
      "press \(site.rawValue, privacy: .public): type \(event?.type.rawValue ?? 0, privacy: .public), key \(event?.type == .keyDown ? Int(event?.keyCode ?? 0) : -1, privacy: .public), age \(event.map { now - $0.timestamp } ?? -1, privacy: .public), source pid \(pid, privacy: .public), state \(state, privacy: .public), window \(event?.windowNumber ?? -1, privacy: .public), counted \(proof != nil, privacy: .public)"
    )
  }

  /// The event's source fields (the posting process and the source state); -1 for both when the event has no CGEvent.
  static let cgEventSource: (NSEvent) -> (pid: Int64, state: Int64) = { e in
    guard let cg = e.cgEvent else { return (-1, -1) }
    return (cg.getIntegerValueField(.eventSourceUnixProcessID), cg.getIntegerValueField(.eventSourceStateID))
  }

  /// A start spends the proof, fresh or not: one press, one start. True = the start runs under a pty.
  func takeOwnerPress() -> Bool {
    if carriedPress {
      carriedPress = false
      ownerPress = nil
      return true
    }
    let proof = ownerPress
    ownerPress = nil
    return OwnerPress.isFresh(proof, now: pressClock())
  }

  /// Whether the control at `site` is being pressed by the person's own hand, for a choice that starts nothing: no proof is left for a start.
  func isOwnerPress(site: PressSite) -> Bool {
    notePress(site: site)
    return takeOwnerPress()
  }

  /// #1393 R1-3: setup's start. The press is judged at once, before anything awaits (`maxProofAge` stays two seconds); a start that
  /// proved fresh then is carried through the helper's install ask, which can take much longer. The ask runs first when
  /// `SuperviseAgent.needsReinstall` says so. A start that finds no fresh proof runs as it always did, with no tty.
  /// The press is handed to this start's own `begin` only (#1393 R2-1): `start` gets a `PressCarry` and runs its begin through
  /// `carry.begin`. The host's flag is up only for that one synchronous call on the main actor, so no other caller can read it, and a
  /// start that never begins (Main already up) leaves nothing behind.
  func startAfterHelper<T>(retry: () async -> Void, start: (PressCarry) async -> T) async -> T {
    let pressed = takeOwnerPress()
    if SuperviseAgent.needsReinstall(problem: lastProblem, state: state) { await retry() }
    return await start(PressCarry(host: self, pending: pressed))
  }

  /// One start's carried press: spent by the first begin run through it, never visible outside that call.
  @MainActor final class PressCarry {
    private let host: SuperviseAgentHost
    private var pending: Bool
    init(host: SuperviseAgentHost, pending: Bool) {
      self.host = host
      self.pending = pending
    }
    func begin(_ body: () -> Bool) -> Bool {
      host.carriedPress = pending
      pending = false
      defer { host.carriedPress = false }
      return body()
    }
  }

  /// The event's kind for the check: nil for no event. A held key repeating is not a press.
  static func pressKind(_ e: NSEvent?) -> OwnerPress.Kind? {
    guard let e else { return nil }
    switch e.type {
    case .leftMouseDown: return .leftMouseDown
    case .leftMouseUp: return .leftMouseUp
    case .keyDown where !e.isARepeat && e.keyCode == 36: return .returnKeyDown
    case .keyDown where !e.isARepeat && e.keyCode == 49: return .spaceKeyDown
    default: return .other
    }
  }

  /// The real pty runner: `PtyRunner` (its own process group, the whole group ended at the limit), shaped as a `Run`.
  static let ptyRun: SuperviseAgentRunner.Run = { argv, env, timeout in
    ptyResult(PtyRunner.run(argv, env: env ?? [:], timeout: timeout))
  }

  /// A pty run as a `RunResult`. The terminal merges stdout and stderr, so a failure's text is given as stderr (the note is made from it),
  /// cleaned of escapes with the CLI's own lines first; a start that hit its limit says `timedOut`, as the plain runner does.
  nonisolated static func ptyResult(_ o: PtyRunner.Outcome) -> RunResult {
    switch o {
    case .finished(let status, let text):
      let plain = status == 0 ? SuperviseAgent.plainLines(text).joined(separator: "\n") : SuperviseAgent.failureText(text)
      return RunResult(
        status: status, stdout: status == 0 ? Data(plain.utf8) : Data(), stderr: status == 0 ? Data() : Data(plain.utf8), timedOut: false)
    case .timedOut(let text):
      return RunResult(status: -1, stdout: Data(), stderr: Data(SuperviseAgent.failureText(text).utf8), timedOut: true)
    case .couldNotRun(let why):
      return RunResult(status: 127, stdout: Data(), stderr: Data(why.utf8), timedOut: false)
    }
  }
}

extension SupervisorController {
  /// The menu's Restart and the one in "My agent now": a press in the app. The start it may send is sent inside this call, so the proof is spent or dropped here.
  /// `asked: true`: a busy agent is restarted without the question.
  func restartFromPress(site: PressSite, asked: Bool = false) {
    SuperviseAgentHost.shared.notePress(site: site)
    defer { SuperviseAgentHost.shared.ownerPress = nil }
    restart(asked: asked)
  }

  /// "My agent now"'s Start. An agent in a window starts without any proof of a press. The helper's Stop is lifted only by the person's own press on
  /// that button; without it (an assistive press) that Stop stands, and without a window the notice says so. The menu's Start needs no proof: no
  /// page is near it.
  func startFromAgentNow() {
    SuperviseAgentHost.shared.notePress(site: .agentNow)
    defer { SuperviseAgentHost.shared.ownerPress = nil }
    startFromPress()
  }

  /// "My agent now"'s Stop, once the question is answered: at once, and during a move on both sides (`AgentPlace`).
  func stopFromAgentNow() {
    let place = agentPlace
    if place.stopsWindow { stop() }
    guard place.stopsHelper else { return }
    let cfg = supervisor.currentConfig()
    SuperviseAgentHost.shared.stopSdkMain(config: cfg, home: Self.talosHome(cfg: cfg, env: launchEnv)) { [weak self] ok in
      // an agent in a window has stopped all the same: the supervisor asks the helper again before anything moves
      if !ok, !place.windowUp { self?.notice = MacAgentNowText.stopFailed }
    }
  }
}

/// The buttons that count as the owner's press. The raw value is the log's name for it.
enum PressSite: String, Sendable {
  case statusMenu = "menu"
  /// "My agent now", in the Mac's own window and inside the Talos page: only an event on that very block is a proof (`PressWindows`). What
  /// asks for the proof is the helper's Stop: Start of an agent in a window goes ahead without one.
  case agentNow = "agent-now"
  /// The three cards in Settings, Permissions, in the same two places: a choice that lets the agent ask less.
  case permissionMode = "permission-mode"
  /// The start command and the import in Settings, Setup: the whole command, so the same choice and more.
  case startCommand = "start-command"
  case setup

  /// A block that shares its window with other things, so the window's number says too little.
  var isBlock: Bool { self == .agentNow || self == .permissionMode || self == .startCommand }
}

/// Where each press site is: the status menu's click belongs to no window of ours (the live click had window number 0); setup is a window, and
/// "My agent now" and the permission cards are blocks in one. A `PressWindowReader` in each says which. A window not drawn yet is window 0 here, which matches nothing.
@MainActor
enum PressWindows {
  private static var numbers: [PressSite: () -> Int] = [:]
  static func register(_ site: PressSite, number: @escaping () -> Int) { numbers[site] = number }
  static func forget(_ site: PressSite) { numbers[site] = nil }
  /// Every such block on screen: it can stand in two windows at once, and closing one must not forget the other.
  private static var blocks: [PressSite: NSHashTable<NSView>] = [:]
  fileprivate static func add(_ block: NSView, _ site: PressSite) {
    // stored by hand: a table is a class, so adding to one that `default:` made would leave it out of the dictionary
    let table = blocks[site] ?? .weakObjects()
    table.add(block)
    blocks[site] = table
  }

  static func place(of site: PressSite, event: NSEvent? = nil) -> OwnerPress.Place {
    switch site {
    case .statusMenu: return .statusMenu
    case .agentNow, .permissionMode, .startCommand:
      return .window(event.flatMap { e in blocks[site]?.allObjects.first { owns($0, e) }?.window?.windowNumber } ?? 0)
    case .setup: return .window(numbers[site]?() ?? 0)
    }
  }

  /// Whether `event` was made on the block itself. Inside the Talos page the block shares its window with the page, so the window's number says
  /// too little: a click has to lie on the block with nothing of the page over it, and for a key the part has to hold the keyboard.
  private static func owns(_ block: NSView, _ event: NSEvent) -> Bool {
    guard let w = block.window, event.windowNumber == w.windowNumber, !block.isHiddenOrHasHiddenAncestor else { return false }
    var home = block.superview
    while let v = home, !(v is MacSettingsPartView), v !== w.contentView { home = v.superview }
    guard let home else { return false }
    if event.type == .keyDown {
      var r: NSResponder? = w.firstResponder
      if home === w.contentView, r === w { return true }  // the Mac's own window: there is no page in it
      while let x = r, x !== home { r = (x as? NSView)?.superview ?? x.nextResponder }
      return r != nil
    }
    guard block.bounds.contains(block.convert(event.locationInWindow, from: nil)) else { return false }
    var hit = w.contentView?.superview?.hitTest(event.locationInWindow)
    while let v = hit, v !== home { hit = v.superview }
    return hit != nil
  }
}

/// A view with no drawing that tells `PressWindows` which window it sits in.
struct PressWindowReader: NSViewRepresentable {
  let site: PressSite
  func makeNSView(context: Context) -> NSView { Reader(site) }
  func updateNSView(_ view: NSView, context: Context) {}

  private final class Reader: NSView {
    let site: PressSite
    init(_ site: PressSite) {
      self.site = site
      super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { nil }
    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      let site = site
      if site.isBlock {
        MainActor.assumeIsolated { PressWindows.add(self, site) }
      } else if window != nil {
        MainActor.assumeIsolated { PressWindows.register(site) { [weak self] in self?.window?.windowNumber ?? 0 } }
      } else {
        MainActor.assumeIsolated { PressWindows.forget(site) }
      }
    }
  }
}
