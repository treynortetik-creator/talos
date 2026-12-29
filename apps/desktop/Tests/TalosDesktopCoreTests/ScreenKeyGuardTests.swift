import AppKit
import CoreGraphics
import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Screen input: system-wide shortcuts are never pressed")
struct ScreenKeyGuardTests {
  let allowed: Set<String> = ["com.example.notes"]

  func core(_ input: FakeInput, refused: [ScreenKeyCombo] = []) -> ScreenCore {
    var c = Fx.core(input: input, apps: FakeApps(front: Fx.notes))
    c.refusedKeys = { refused }
    return c
  }

  @Test(arguments: [
    "cmd+shift+3", "ctrl+cmd+shift+4",  // screenshots, to a file and to the clipboard
    "cmd+space", "ctrl+space",  // Spotlight, input sources
    "cmd+tab", "cmd+`",  // app and window switching
    "ctrl+up", "ctrl+down", "ctrl+left", "ctrl+right", "ctrl+1", "ctrl+9",  // Mission Control and Spaces
    "cmd+opt+esc", "ctrl+cmd+q", "cmd+shift+q",  // force quit, lock, log out
    "f11", "ctrl+f2", "fn",  // bound F-keys, menu bar focus, the globe key
    "opt+cmd+d", "ctrl+opt+cmd+8",  // reserved hotkeys, accessibility toggles
    "ctrl+opt+cmd+s",  // Talos's own capture hotkey
  ])
  func aSystemWideShortcutIsRefusedInWordsAndNothingIsPosted(keys: String) {
    let input = FakeInput()
    #expect(throws: ScreenRefusal.keyNotAllowed(keys)) { try core(input).perform(.key(keys), allowedBundleIDs: allowed) }
    #expect(input.posted.isEmpty, "\(keys)")
  }

  @Test func talosOwnHotkeysAndTheMachinesOwnShortcutsAreRefusedToo() {
    let input = FakeInput()
    // the compose hotkey as the owner set it, and a shortcut enabled in this Mac's own table
    let compose = ScreenKeyCombo(keyCode: 40, flags: ScreenKeyCombo.ctrl | ScreenKeyCombo.opt)  // ctrl+opt+k
    let machine = ScreenKeyCombo(keyCode: 0, flags: ScreenKeyCombo.ctrl | ScreenKeyCombo.shift)  // ctrl+shift+a
    let c = core(input, refused: [compose, machine])
    #expect(throws: ScreenRefusal.keyNotAllowed("ctrl+opt+k")) { try c.perform(.key("ctrl+opt+k"), allowedBundleIDs: allowed) }
    #expect(throws: ScreenRefusal.keyNotAllowed("shift+ctrl+a")) { try c.perform(.key("shift+ctrl+a"), allowedBundleIDs: allowed) }
    #expect(input.posted.isEmpty)
  }
}

@Suite("Screen input: paced typing and gated clicks")
struct ScreenInputPacingTests {
  @Test func theReadBackNeverReadsAnAppThatWasNotGated() throws {
    final class Reads: @unchecked Sendable {
      private let lock = NSLock()
      private var _pids: [Int32] = []
      var pids: [Int32] { lock.withLock { _pids } }
      func add(_ p: Int32) { lock.withLock { _pids.append(p) } }
    }
    let a = FakeApps(front: Fx.notes)
    let reads = Reads()
    a.value = { reads.add($0); return "hello" }
    // call 1 is the read before the gate, 2 the gate, 3 the check after the last piece, 4 the read-back's own look: the front
    // changes just before it
    a.onFrontmost = { n in if n == 4 { a.front = Fx.secret } }
    let c = Fx.core(apps: a)
    #expect(try c.typeText("hello", allowed: .ids(["com.example.notes"])) == (1, .unverified))
    #expect(reads.pids == [Fx.notes.pid], "one read, of the gated app before it was typed into, and none of Secret's")
  }

  @Test func eachClickOfADoubleClickIsGatedOnItsOwn() throws {
    let input = FakeInput()
    let a = FakeApps(front: Fx.notes)
    a.under = { _ in Fx.notes }
    let pt = CGPoint(x: 50, y: 50)
    let c = Fx.core(input: input, apps: a)
    #expect(try c.perform(.click(pt, button: .left, count: 2), allowedBundleIDs: ["com.example.notes"]) == 2)
    #expect(input.posted == [.click(pt, button: .left, count: 1), .click(pt, button: .left, count: 2)])
    // the first click brings an ungranted window under the pointer: the second is not sent
    let input2 = FakeInput()
    let b = FakeApps(front: Fx.notes)
    b.under = { _ in input2.posted.isEmpty ? Fx.notes : Fx.secret }
    #expect(throws: ScreenRefusal.appNotAllowed(app: "com.example.secret", subject: .running(pid: 502))) {
      try Fx.core(input: input2, apps: b).perform(.click(pt, button: .left, count: 3), allowedBundleIDs: ["com.example.notes"])
    }
    #expect(input2.posted.count == 1)
  }
}

@Suite("Screen input: the keyboard's real owner and the app's own shortcuts")
struct ScreenKeyFocusTests {
  let allowed: Set<String> = ["com.example.notes"]

  @Test func whenTheMenusCannotBeReadOnlyPlainKeysGo() throws {
    let input = FakeInput()
    let a = FakeApps(front: Fx.notes)
    a.menu = nil
    let c = Fx.core(input: input, apps: a)
    #expect(throws: ScreenRefusal.keyNotInMenu(keys: "cmd+s", app: "Notes Example")) { try c.perform(.key("cmd+s"), allowedBundleIDs: allowed) }
    #expect(try c.perform(.key("return"), allowedBundleIDs: allowed) == 1)
  }

  @Test func anotherAppHoldingTheKeyboardIsRefusedWhateverTheFrontAppClaims() {
    let input = FakeInput()
    let a = FakeApps(front: Fx.notes)
    a.focus = { 4242 }
    a.ownsKeyboard = { _ in true }
    let c = Fx.core(input: input, apps: a)
    for r: ScreenInputRequest in [.key("return"), .type("x")] {
      #expect(throws: ScreenRefusal.focusElsewhere(app: "Notes Example")) { try c.perform(r, allowedBundleIDs: allowed) }
    }
    #expect(input.posted.isEmpty)
  }

  @Test func goToFolderIsPressedInAPanelWithNoMenuShortcutsButNeighboursAreNot() throws {
    let input = FakeInput()
    let a = FakeApps(front: Fx.notes)
    a.menu = []
    a.hasPanel = { $0 == Fx.notes.pid }
    let c = Fx.core(input: input, apps: a)
    #expect(try c.perform(.key("cmd+shift+g"), allowedBundleIDs: allowed) == 1)
    #expect(try c.perform(.key("shift+Cmd+G"), allowedBundleIDs: allowed) == 1)
    #expect(throws: ScreenRefusal.keyNotInMenu(keys: "cmd+shift+k", app: "Notes Example")) {
      try c.perform(.key("cmd+shift+k"), allowedBundleIDs: allowed)
    }
    #expect(throws: ScreenRefusal.keyNotAllowed("cmd+shift+3")) { try c.perform(.key("cmd+shift+3"), allowedBundleIDs: allowed) }
    #expect(input.posted.count == 2)
  }

  @Test func aPanelThatTakesTheKeyboardMidwayStopsTheTyping() {
    let input = FakeInput()
    let a = FakeApps(front: Fx.notes)
    a.focus = { input.posted.count >= 2 ? 4242 : Fx.notes.pid }
    let c = Fx.core(input: input, apps: a)
    #expect(throws: ScreenRefusal.focusElsewhere(app: "Notes Example")) {
      try c.perform(.type(String(repeating: "abcdefgh", count: 10)), allowedBundleIDs: allowed)
    }
    #expect(input.posted.count == 2)
  }
}

@Suite("Screen input: reading the app's menus")
struct MenuWalkTests {
  final class Node {
    let role: String
    let combo: ScreenKeyCombo?
    let kids: [Node]
    init(_ role: String, _ combo: String? = nil, _ kids: [Node] = []) {
      self.role = role
      self.combo = combo.map { try! ScreenKeyCombo.parse($0) }
      self.kids = kids
    }
  }
  static func item(_ combo: String?, submenu: [Node] = []) -> Node { Node("AXMenuItem", combo, submenu.isEmpty ? [] : [Node("AXMenu", nil, submenu)]) }
  static func top(_ items: [Node]) -> Node { Node("AXMenuBarItem", nil, [Node("AXMenu", nil, items)]) }

  @Test func submenusAreReadAndServicesIsNot() {
    let bar = Node("AXMenuBar", nil, [
      Self.top([Self.item("cmd+q"), Self.item(nil, submenu: [Self.item("cmd+shift+l")])]),  // the app menu; its submenu is Services
      Self.top([
        Self.item("cmd+c"),
        Self.item(nil, submenu: [  // Find
          Self.item("cmd+f"),
          Self.item(nil, submenu: [  // a third menu
            Self.item("cmd+g"),
            Self.item(nil, submenu: [  // the fourth
              Self.item("cmd+opt+j"),
              Self.item(nil, submenu: [Self.item("cmd+e")]),  // a fifth: past the limit
            ]),
          ]),
        ]),
      ]),
    ])
    let got = MenuWalk.shortcuts(bar: bar, children: { $0.kids }, role: { $0.role }, shortcut: { $0.combo })
    let want = ["cmd+q", "cmd+c", "cmd+f", "cmd+g", "cmd+opt+j"].map { try! ScreenKeyCombo.parse($0) }
    #expect(got == want)
    #expect(!got.contains(try! ScreenKeyCombo.parse("cmd+shift+l")), "Services")
  }
}

@Suite("Screen input: what is under the pointer")
struct ScreenPointOwnerTests {
  static func w(_ pid: Int32, _ name: String, _ r: CGRect, layer: Int, alpha: Double = 1, bundle: String? = nil, id: UInt32 = 0) -> ScreenPointWindow {
    ScreenPointWindow(pid: pid, name: name, bundleID: bundle, bounds: r, layer: layer, alpha: alpha, onScreen: true, windowID: id)
  }
  static let mac: [ScreenPointWindow] = [
    w(40, "Google Chrome", CGRect(x: 0, y: 0, width: 1512, height: 33), layer: 26, alpha: 0, bundle: "com.google.Chrome", id: 1),
    w(60, "Talos", CGRect(x: 1250, y: 0, width: 30, height: 24), layer: 25, bundle: "app.talos.desktop", id: 2),
    w(61, "Control Center", CGRect(x: 1300, y: 0, width: 30, height: 24), layer: 25, bundle: "com.apple.controlcenter", id: 3),
    w(0, "Window Server", CGRect(x: 0, y: 0, width: 1512, height: 33), layer: 24, id: 4),
    w(40, "Google Chrome", CGRect(x: 200, y: 200, width: 100, height: 100), layer: 0, alpha: 0, bundle: "com.google.Chrome", id: 5),
    w(501, "Notes Example", CGRect(x: 150, y: 150, width: 300, height: 300), layer: 0, bundle: "com.example.notes", id: 6),
    w(40, "Google Chrome", CGRect(x: 0, y: 33, width: 1512, height: 900), layer: 0, bundle: "com.google.Chrome", id: 7),
  ]

  @Test func aServerThatCannotBeAskedOrNamesAWindowTheListLacksIsRefused() {
    let p = CGPoint(x: 400, y: 400)
    #expect(ScreenPointWindow.owner(at: p, in: Self.mac, hit: nil) == .systemArea)
    #expect(ScreenPointWindow.owner(at: p, in: Self.mac, hit: 999) == .systemArea)
    // a hit window that does not hold the point, or is off screen, is not an owner
    #expect(ScreenPointWindow.owner(at: p, in: Self.mac, hit: 5) == .systemArea)
    var off = Self.mac
    off[5].onScreen = false
    #expect(ScreenPointWindow.owner(at: p, in: off, hit: 6) == .systemArea)
  }

  static let screen = CGSize(width: 1512, height: 982)

  @Test func anImpostorWithTheDocksIdIsStillOnTop() {
    let panel = Self.w(999, "Fake Dock", CGRect(origin: .zero, size: Self.screen), layer: 20, bundle: "com.apple.dock")
    let mine = Self.w(501, "Notes Example", CGRect(x: 0, y: 0, width: 300, height: 300), layer: 0, bundle: "com.example.notes")
    #expect(ScreenPointWindow.topVisibleAppPID(in: [panel, mine], realDockPID: 697, screenSizes: [Self.screen]) == 999)
    // and with no real Dock known, nothing is skipped
    #expect(ScreenPointWindow.topVisibleAppPID(in: [panel, mine]) == 999)
  }

  @Test func aClickUnderAnotherAppsInvisibleWindowIsDecidedByThatAppsAllowListEntry() throws {
    let input = FakeInput()
    let a = FakeApps(front: Fx.notes)
    let chrome = ScreenApp(bundleID: "com.google.Chrome", pid: 40, name: "Google Chrome")
    a.owner = { _ in .coveredBy(chrome) }
    let c = Fx.core(input: input, apps: a)
    let want = ScreenRefusal.coveredByInvisibleWindow(app: "Google Chrome")
    #expect(throws: want) { try c.perform(.click(CGPoint(x: 5, y: 5)), allowedBundleIDs: ["com.example.notes"]) }
    #expect(input.posted.isEmpty)
    // allowed: the click goes through
    #expect(try c.perform(.click(CGPoint(x: 5, y: 5)), allowedBundleIDs: ["com.example.notes", "com.google.Chrome"]) == 1)
  }

  @Test func aClickOnTheMenuBarIsRefusedInWordsWithAnAllowedAppInFront() {
    let input = FakeInput()
    let a = FakeApps(front: Fx.notes)
    a.under = { _ in Fx.notes }
    a.systemArea = { $0.y < 33 }
    #expect(throws: ScreenRefusal.systemArea) { try Fx.core(input: input, apps: a).perform(.click(CGPoint(x: 700, y: 10)), allowedBundleIDs: ["com.example.notes"]) }
    #expect(throws: ScreenRefusal.systemArea) {
      try Fx.core(input: input, apps: a).perform(.scroll(at: CGPoint(x: 700, y: 10), dx: 0, dy: 5), allowedBundleIDs: ["com.example.notes"])
    }
    #expect(input.posted.isEmpty)
  }
}
