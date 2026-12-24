import AppKit
import OSLog
import SwiftUI
import TalosDesktopCore

/// The menus at the top of the screen, beside the Apple logo (Talos, Edit, Window, Help). A menu-bar-only app has none of
/// its own, so the owner found no Settings there. They are built here from `AppMenuSpec` and installed as
/// `NSApp.mainMenu`, which works with or without a Dock icon: the menu shows whenever Talos is the frontmost app. The
/// actions go through one `run` closure so a test can press every item and see what it asked for.
@MainActor
final class AppMenu: NSObject, NSMenuItemValidation {
  static let shared = AppMenu()

  struct Host {
    var run: (AppMenuSpec.Action) -> Void
    var companionOn: () -> Bool
    var signedIn: () -> Bool
    /// True only when the page itself said the owner is signed out (`PageState.offersSignIn`), never while it is loading or
    /// the relay is down.
    var offersSignIn: () -> Bool
    var hasRelay: () -> Bool
    /// True while a Talos web window is the key or main window; View > Reload is dimmed otherwise.
    var canReload: () -> Bool = { true }
    /// "Check for Updates…", or "Update to x…" once one is downloaded; and whether the dot shows.
    var updateTitle: () -> String = { UpdateMenu.checkTitle }
    var updateDot: () -> Bool = { false }
  }

  var host: Host?
  /// The small clay-coloured dot beside "Update to x…".
  static let dot: NSImage = {
    let img = NSImage(size: NSSize(width: 9, height: 9), flipped: false) { r in
      NSColor(red: 0xD9 / 255, green: 0x69 / 255, blue: 0x2B / 255, alpha: 1).setFill()
      NSBezierPath(ovalIn: r).fill()
      return true
    }
    img.accessibilityDescription = "Update ready"
    return img
  }()
  private(set) var menu: NSMenu?
  private var observers: [NSObjectProtocol] = []

  // MARK: building

  func build() -> NSMenu {
    let main = NSMenu(title: "Main")
    for spec in AppMenuSpec.all {
      let host = NSMenuItem(title: spec.title, action: nil, keyEquivalent: "")
      let sub = NSMenu(title: spec.title)
      for entry in spec.items {
        guard let e = entry else { sub.addItem(.separator()); continue }
        sub.addItem(item(e))
      }
      host.submenu = sub
      main.addItem(host)
      if spec.title == AppMenuSpec.talosMenu.title { main.addItem(editItem()) }
    }
    return main
  }

  private func item(_ e: AppMenuSpec.Item) -> NSMenuItem {
    let i: NSMenuItem
    switch e.action {
    case .hide:
      i = NSMenuItem(title: e.title, action: #selector(NSApplication.hide(_:)), keyEquivalent: e.key)
      i.target = NSApp
    case .hideOthers:
      i = NSMenuItem(title: e.title, action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: e.key)
      i.target = NSApp
    case .showAll:
      i = NSMenuItem(title: e.title, action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: e.key)
      i.target = NSApp
    case .closeWindow:
      i = NSMenuItem(title: e.title, action: #selector(NSWindow.performClose(_:)), keyEquivalent: e.key)  // responder chain
    case .minimize:
      i = NSMenuItem(title: e.title, action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: e.key)
    default:
      i = NSMenuItem(title: e.title, action: #selector(fire(_:)), keyEquivalent: e.key)
      i.target = self
      i.representedObject = e.action.rawValue
    }
    var mods: NSEvent.ModifierFlags = e.key.isEmpty ? [] : [.command]
    if e.shift { mods.insert(.shift) }
    if e.option { mods.insert(.option) }
    i.keyEquivalentModifierMask = mods
    return i
  }

  /// Undo, Cut, Copy, Paste, Select All: without this Cmd-V does nothing in Settings' text boxes.
  private func editItem() -> NSMenuItem {
    let edit = NSMenu(title: "Edit")
    func add(_ title: String, _ action: Selector, _ key: String, _ mods: NSEvent.ModifierFlags = .command) {
      let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
      i.keyEquivalentModifierMask = mods
      edit.addItem(i)
    }
    add("Undo", Selector(("undo:")), "z")
    add("Redo", Selector(("redo:")), "z", [.command, .shift])
    edit.addItem(.separator())
    add("Cut", #selector(NSText.cut(_:)), "x")
    add("Copy", #selector(NSText.copy(_:)), "c")
    add("Paste", #selector(NSText.paste(_:)), "v")
    add("Select All", #selector(NSText.selectAll(_:)), "a")
    let host = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
    host.submenu = edit
    return host
  }

  // MARK: installing

  /// What a menu looks like to the owner: titles, keys and who answers. Compared by content, because SwiftUI keeps the same
  /// NSMenu object and swaps its items in place (measured with a SwiftUI probe, 2026-11-01), so "is it my object" says yes
  /// while Settings and Help are gone.
  static func signature(_ m: NSMenu?) -> [[String]] {
    guard let m else { return [] }
    return m.items.map { top -> [String] in
      let subs = top.submenu?.items.map { i -> String in
        let t: String = i.target === NSApp ? "app" : (i.target is AppMenu ? "menu" : (i.target == nil ? "chain" : "other"))
        // the update item's title changes with the update's state; its place in the menu is what is kept
        let title = (i.representedObject as? String) == AppMenuSpec.Action.checkForUpdates.rawValue ? UpdateMenu.checkTitle : i.title
        return i.isSeparatorItem ? "-" : "\(title)|\(i.keyEquivalent)|\(i.keyEquivalentModifierMask.rawValue)|\(t)"
      } ?? []
      return ["# \(top.title)"] + subs
    }
  }

  /// True when `NSApp.mainMenu` still holds our items.
  var isInstalledIntact: Bool {
    let want = expected ?? Self.signature(build())
    expected = want
    return MenuIntegrity.holds(Self.signature(NSApp.mainMenu), want)
  }
  private var expected: [[String]]?
  private var mainMenuWatch: NSKeyValueObservation?
  private var pollTimer: Timer?
  /// The top menus the owner holds open; repairs wait while any is (a new `NSApp.mainMenu` ends the click, #1866).
  private let tracking = MenuTrackingState(clock: { Date() })
  var isTracking: Bool { tracking.isTracking }
  /// Decides when to look, when to reinstall and when to wait; the rules live in Core so they are tested without AppKit.
  private lazy var scheduler = MenuRepairScheduler(
    clock: { Date() },
    later: { delay, run in
      let t = Timer(timeInterval: delay, repeats: false) { _ in MainActor.assumeIsolated { run() } }
      RunLoop.main.add(t, forMode: .common)
    },
    isIntact: { [weak self] in self?.isInstalledIntact ?? true },
    isTracking: { [weak self] in self?.isTracking ?? false },
    install: { [weak self] in self?.install() },
    refused: { limit, window in
      Self.log.error("top menu was rebuilt \(limit) times in \(Int(window)) s; leaving it alone until that passes")
    })
  private static let log = Logger(subsystem: "app.talos.desktop", category: "menu")

  /// Makes this the app's menu. Called at launch and again whenever SwiftUI or another window changed it. A menu whose items
  /// were replaced is not ours any more, even when it is the same object, so it is rebuilt.
  func install() {
    if !isInstalledIntact || menu == nil {
      let m = build()
      menu = m
      NSApp.mainMenu = m
    }
    if let help = NSApp.mainMenu?.items.first(where: { $0.title == AppMenuSpec.helpMenu.title })?.submenu { NSApp.helpMenu = help }
  }

  /// Keeps the menu in place for the life of the app: on activation, on a window becoming key, whenever a menu's items change
  /// (SwiftUI rewrites them after the first activation), and whenever `NSApp.mainMenu` itself is assigned a new menu, which
  /// posts none of those (SwiftUI does that when a window closes and nothing becomes key). Repairs are limited by
  /// `MenuRepairBudget`: a burst of twenty in ten seconds is allowed, and a fight that keeps refusing backs off to a few a minute.
  func keepInstalled() {
    guard observers.isEmpty else { return }
    mainMenuWatch = NSApp.observe(\.mainMenu, options: [.new]) { [weak self] _, _ in
      MainActor.assumeIsolated { self?.repairSoon() }
    }
    // A swap that posts nothing at all (a submenu replaced on an item) would otherwise stay until the next notification.
    // The check is a few dozen string compares and does nothing when the menu is whole.
    // `MenuRepairBudget.heldGap` is longer than this period, so a fight only the poll sees is still counted.
    let poll = Timer(timeInterval: AppMenuPoll.period, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.repairSoon() }
    }
    poll.tolerance = 0.5
    RunLoop.main.add(poll, forMode: .common)
    pollTimer = poll
    let nc = NotificationCenter.default
    observers.append(
      nc.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: .main) { [weak self] note in
        nonisolated(unsafe) let menu = note.object as? NSMenu  // posted on the main thread
        MainActor.assumeIsolated {
          if let menu { self?.tracking.began(menu, under: NSApp.mainMenu, parent: { $0.supermenu }) }
        }
      })
    observers.append(
      nc.addObserver(forName: NSMenu.didEndTrackingNotification, object: nil, queue: .main) { [weak self] note in
        let id = note.object.map { ObjectIdentifier($0 as AnyObject) }
        MainActor.assumeIsolated {
          if let id { self?.tracking.ended(id) }
          self?.repairSoon()
        }
      })
    // Focus moving away ends any tracking, so a lost end notification cannot hold repairs back.
    observers.append(
      nc.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.tracking.reset() }
      })
    for name in [
      NSApplication.didBecomeActiveNotification, NSWindow.didBecomeKeyNotification, NSMenu.didAddItemNotification,
      NSMenu.didRemoveItemNotification,
    ] {
      observers.append(
        nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          MainActor.assumeIsolated { self?.repairSoon() }
        })
    }
  }

  /// One check a moment later, however many notifications arrived: SwiftUI finishes its rewrite before we look.
  func repairSoon(after delay: TimeInterval = 0.05) { scheduler.repairSoon(after: delay) }

  // MARK: acting

  @objc func fire(_ sender: NSMenuItem) {
    guard let raw = sender.representedObject as? String, let a = AppMenuSpec.Action(rawValue: raw) else { return }
    host?.run(a)
  }

  func validateMenuItem(_ item: NSMenuItem) -> Bool {
    guard let raw = item.representedObject as? String, let a = AppMenuSpec.Action(rawValue: raw), let host else { return true }
    switch a {
    case .companionToggle:
      item.state = host.companionOn() ? .on : .off
      return true
    case .signIn:
      item.isHidden = !host.offersSignIn()
      return host.hasRelay()
    case .signOut:
      item.isHidden = !host.signedIn()
      return true
    case .reload:
      return host.canReload()
    case .checkForUpdates:
      item.title = host.updateTitle()
      item.image = host.updateDot() ? Self.dot : nil
      return true
    default:
      return true
    }
  }

  /// Dock icon clicked with no window showing: bring something back.
  /// A Dock click. During setup it brings setup forward, never the big window.
  func reopen() { host?.run(SetupHold.holds(.unasked) ? .setupChecklist : .showTalos) }
}
