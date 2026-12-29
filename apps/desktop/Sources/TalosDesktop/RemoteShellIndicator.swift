import AppKit
import Foundation
import TalosDesktopCore

/// What the owner sees for as long as a remote shell is open (docs/SECURITY.md, remote terminal): a small window on every Space and a red badge in
/// the menu bar, both saying "Remote shell open", which device opened it and for how many minutes, and both with a Close.
///
/// Neither can be answered by an agent. The window is a prompt window (`SyntheticInputGuard.isPromptWindow`): a synthetic event aimed at it is
/// dropped, and it is excluded from screen capture (`sharingType` none, and `ScreenSecretWindows`, which the screen helper reads), so an agent's
/// screenshot neither shows it nor can aim at it. Close is a real click only (`NeedsYouPopupView.isRealClick`): a click an agent posts, an
/// Accessibility press or AppleScript closes nothing.
final class RemoteShellPanel: NSPanel {
  private var secretNumber: UInt32?

  init() {
    super.init(contentRect: NSRect(x: 0, y: 0, width: 360, height: 44), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    isFloatingPanel = true
    becomesKeyOnlyIfNeeded = true
    level = .floating
    hidesOnDeactivate = false
    isOpaque = false
    backgroundColor = .clear
    hasShadow = true
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    isMovable = false
    canHide = false
    isReleasedWhenClosed = false
    animationBehavior = .none
    sharingType = .none  // out of screenshots and screen shares (a request, not a guarantee: `ScreenSecretWindows` is the app's own)
    defaultButtonCell = nil
  }

  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
  override func keyDown(with event: NSEvent) {}
  override func performKeyEquivalent(with event: NSEvent) -> Bool { false }

  /// Registers this window's number with `ScreenSecretWindows` (what `ScreenCore` reads at capture time).
  func hideFromCapture() {
    guard windowNumber > 0 else { return }
    if let old = secretNumber, old != UInt32(windowNumber) { ScreenSecretWindows.set(old, hidden: false) }
    secretNumber = UInt32(windowNumber)
    ScreenSecretWindows.set(UInt32(windowNumber), hidden: true)
  }

  func forgetCapture() {
    if let n = secretNumber { ScreenSecretWindows.set(n, hidden: false) }
    secretNumber = nil
  }

  override func orderOut(_ sender: Any?) {
    forgetCapture()
    super.orderOut(sender)
  }

  override func close() {
    forgetCapture()
    super.close()
  }
}

@MainActor
final class RemoteShellIndicator: NSObject {
  /// The words, built in one place. `minutes` counts whole minutes since the shell opened.
  static func line(device: String, minutes: Int) -> String { "Remote shell open \u{00B7} \(device) \u{00B7} \(minutes) min" }
  static func badge(device: String, minutes: Int) -> String { line(device: device, minutes: minutes) + " \u{00B7} Close" }
  static let refreshSeconds: TimeInterval = 15

  /// Called when the owner really clicked Close.
  var onClose: () -> Void = {}
  /// The event the app is handling when a button's action runs; tests bring their own.
  var handlingEvent: () -> NSEvent? = { NSApp.currentEvent }
  var now: () -> Date = { Date() }
  /// How the window is put on screen; tests make the panel without showing it.
  var orderFront: (NSPanel) -> Void = { $0.orderFrontRegardless() }
  /// Tests leave the menu bar alone.
  private let usesMenuBar: Bool

  private(set) var panel: RemoteShellPanel?
  private(set) var closeButton: NSButton?
  private(set) var label: NSTextField?
  private var item: NSStatusItem?
  private var timer: Timer?
  private var device = ""
  private var since = Date()

  init(usesMenuBar: Bool = true) {
    self.usesMenuBar = usesMenuBar
    super.init()
  }

  var isShowing: Bool { panel != nil }

  func show(device: String, since: Date) {
    hide()
    self.device = device
    self.since = since
    let p = RemoteShellPanel()
    let label = NSTextField(labelWithString: "")
    label.font = .systemFont(ofSize: 13, weight: .semibold)
    label.textColor = .white
    label.lineBreakMode = .byTruncatingMiddle
    label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    let button = FirstMouseButton(title: "Close", target: self, action: #selector(closePressed(_:)))
    button.bezelStyle = .rounded
    button.keyEquivalent = ""  // never Return, never Esc
    button.setAccessibilityLabel("Close the remote shell")
    let row = NSStackView(views: [label, button])
    row.orientation = .horizontal
    row.spacing = 10
    row.alignment = .centerY
    row.edgeInsets = NSEdgeInsets(top: 6, left: 14, bottom: 6, right: 10)
    row.wantsLayer = true
    row.layer?.backgroundColor = NSColor.systemRed.cgColor
    row.layer?.cornerRadius = 10
    p.contentView = row
    label.stringValue = Self.line(device: device, minutes: 999)  // room for the longest minutes before the window is sized
    var size = row.fittingSize.width < 360 ? NSSize(width: 360, height: 44) : row.fittingSize
    if let screen = NSScreen.main { size.width = min(size.width, screen.visibleFrame.width - 32) }
    p.setContentSize(size)
    if let screen = NSScreen.main {
      let f = screen.visibleFrame
      p.setFrameOrigin(NSPoint(x: f.maxX - p.frame.width - 16, y: f.maxY - p.frame.height - 12))
    }
    panel = p
    self.label = label
    closeButton = button
    refresh()
    orderFront(p)
    p.hideFromCapture()
    if usesMenuBar { makeBadge() }
    timer = Timer.scheduledTimer(withTimeInterval: Self.refreshSeconds, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.refresh() }
    }
  }

  func hide() {
    timer?.invalidate()
    timer = nil
    if let item { NSStatusBar.system.removeStatusItem(item) }
    item = nil
    panel?.orderOut(nil)
    panel = nil
    label = nil
    closeButton = nil
  }

  /// The minutes, again, in both places.
  func refresh() {
    let m = max(0, Int(now().timeIntervalSince(since) / 60))
    label?.stringValue = Self.line(device: device, minutes: m)
    if let b = item?.button {
      b.attributedTitle = NSAttributedString(
        string: Self.badge(device: device, minutes: m),
        attributes: [.foregroundColor: NSColor.white, .font: NSFont.systemFont(ofSize: 12, weight: .semibold)])
    }
  }

  private func makeBadge() {
    let it = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    if let b = it.button {
      b.wantsLayer = true
      b.layer?.backgroundColor = NSColor.systemRed.cgColor
      b.layer?.cornerRadius = 4
      b.target = self
      b.action = #selector(closePressed(_:))
      b.setAccessibilityLabel("Remote shell open. Close it.")
    }
    item = it
    refresh()
  }

  /// Close, from the window's button or the badge: only a real click on that button closes it.
  @objc func closePressed(_ sender: NSButton) {
    let e = handlingEvent()
    guard NeedsYouPopupView.isRealClick(e, on: sender) else {
      SyntheticInput.flight.drop(e.map(SyntheticInputGuard.token(of:)) ?? 0)  // the agent that tried is told it answered nothing
      return
    }
    onClose()
  }
}
