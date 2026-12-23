// Ported from t3code apps/web/src/components/QuitHoldOverlay.tsx, commit e783df705d01577366c19e6bb2743c1386b07261, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import AppKit
import SwiftUI
import TalosDesktopCore

/// Feeds `QuitHold` the app's key events (from the one event monitor, `SyntheticInputGuard.installMonitor`, so every Talos window is covered)
/// and shows its hint. A quit it decides on is the top menu's own Quit. Quit chosen in a menu, the Dock's Quit, a logout and an update never
/// pass here and stay immediate.
@MainActor
final class QuitHoldController {
  static let shared = QuitHoldController()

  var quit: () -> Void = {
    if let host = AppMenu.shared.host { host.run(.quit) } else { NSApp.terminate(nil) }
  }
  /// While an alert runs, the menu decides about ⌘Q, as it does for every other key.
  var alertIsUp: () -> Bool = { NSApp.modalWindow != nil }
  /// While Settings waits for a new shortcut, every key is for it: a ⌘Q pressed there is refused in its own words.
  var shortcutIsRecorded: () -> Bool = { ShortcutRecording.shared.slot != nil }
  /// The owner's choice in Settings, read at every key so a change applies at once.
  var choice: () -> QuitShortcut = { QuitShortcut.saved(in: .standard) }
  /// How the hint is put on screen; tests make it without showing it.
  var orderFront: (NSPanel) -> Void = { $0.orderFrontRegardless() }

  private(set) var panel: QuitHintPanel?
  private var hold = QuitHold()
  private var shown: QuitHold.Hint?
  private var timer: Timer?
  /// The key that made the last ⌘Q: its release, and its repeats once ⌘ is up, carry another letter on some keyboard layouts.
  private var qKeyCode: UInt16?
  private let observers = ObserverBag()

  init(center: NotificationCenter = .default) {
    // another app in front gets the releases from now on
    observers.tokens = [
      center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: nil) { [weak self] _ in
        MainActor.assumeIsolated { self?.interrupted() }
      }
    ]
  }

  private func interrupted() {
    _ = hold.handle(.interrupted, at: ProcessInfo.processInfo.systemUptime)
    update()
  }

  /// True: the event goes no further. Releases always go on, so whoever waits for one still gets it.
  func takes(_ event: NSEvent) -> Bool {
    guard let key = key(of: event) else { return false }
    hold.use(choice(), at: event.timestamp)
    // the event's own time, not now: after a stall, repeats that waited in the queue must not look like a long hold
    let r = hold.handle(key, at: event.timestamp)
    update()
    if r.quit { quit() }
    return r.swallow
  }

  private func key(of event: NSEvent) -> QuitHold.Key? {
    guard [.keyDown, .keyUp, .flagsChanged].contains(event.type) else { return nil }
    if alertIsUp() || shortcutIsRecorded() { return .interrupted }
    let modifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
    switch event.type {
    case .keyUp: return event.keyCode == qKeyCode ? .qUp : nil
    case .flagsChanged: return modifiers == .command ? nil : .commandUp
    case .keyDown:
      // `characters`, not `charactersIgnoringModifiers`: with ⌘ down it is the letter the menu matches, on every layout
      let isQ = event.characters?.lowercased() == "q" || (event.isARepeat && event.keyCode == qKeyCode)
      guard isQ else { return .other(isRepeat: event.isARepeat) }
      guard modifiers == .command else { return .otherQ(isRepeat: event.isARepeat) }
      qKeyCode = event.keyCode
      return .commandQ(isRepeat: event.isARepeat)
    default: return nil
    }
  }

  private func wake() {
    let quits = hold.wake(at: ProcessInfo.processInfo.systemUptime)
    update()
    // called here, never through the main queue: a held quit runs a loop of its own, and a main-queue block would hold that queue for all of it
    if quits { quit() }
  }

  private static func words(_ hint: QuitHold.Hint) -> String {
    switch hint {
    case .hold: return MacWords.quitHoldHint
    case .twice: return MacWords.quitTwiceHint
    case .letGo: return MacWords.quitLetGoHint
    }
  }

  private func update() {
    timer?.invalidate()
    timer = nil
    if let at = hold.wakeAt {
      let t = Timer(timeInterval: max(0.01, at - ProcessInfo.processInfo.systemUptime), repeats: false) { [weak self] _ in
        MainActor.assumeIsolated { self?.wake() }
      }
      RunLoop.main.add(t, forMode: .common)
      timer = t
    }
    guard hold.hint != shown else { return }
    shown = hold.hint
    panel?.orderOut(nil)
    panel = nil
    guard let hint = hold.hint else { return }
    let p = QuitHintPanel(text: Self.words(hint), over: NSApp.keyWindow)
    panel = p
    orderFront(p)
  }
}

/// The hint: one line in a pill over the window in front. It takes no key and no click.
final class QuitHintPanel: NSPanel {
  let text: String

  init(text: String, over window: NSWindow?) {
    self.text = text
    super.init(contentRect: NSRect(x: 0, y: 0, width: 400, height: 64), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    isFloatingPanel = true
    level = .floating
    hidesOnDeactivate = false
    ignoresMouseEvents = true
    isOpaque = false
    backgroundColor = .clear
    hasShadow = true
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    isReleasedWhenClosed = false
    animationBehavior = .none
    appearance = window?.effectiveAppearance  // light or dark as the window it lies over
    let host = NSHostingView(rootView: QuitHintView(text: text))
    contentView = host
    setContentSize(host.fittingSize)
    if let f = window?.frame ?? NSScreen.main?.visibleFrame {
      setFrameOrigin(NSPoint(x: f.midX - frame.width / 2, y: f.maxY - f.height * 0.22 - frame.height))
    }
    NSAccessibility.post(
      element: NSApplication.shared, notification: .announcementRequested,
      userInfo: [.announcement: text, .priority: NSAccessibilityPriorityLevel.high.rawValue])
  }

  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

private struct QuitHintView: View {
  let text: String
  var body: some View {
    Text(text)
      .font(.system(size: 24, weight: .bold))
      .foregroundStyle(Color(nsColor: .textBackgroundColor))
      .padding(.horizontal, 32)
      .padding(.vertical, 16)
      .background(Capsule().fill(Color(nsColor: .textColor).opacity(0.95)))
      .fixedSize()
  }
}
