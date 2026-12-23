import AppKit
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosDesktop

// The menus beside the Apple logo, the setup screen's sign-in command and the Settings window, with the real AppKit pieces.
// Runs only with TALOS_GUI_TESTS=1. Nothing here activates the app, uses the general pasteboard or plays a sound.

@MainActor
@Suite("Top menu (real NSMenu)", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct TopMenuGuiTests {
  final class Rec { var ran: [AppMenuSpec.Action] = []; var on = false; var signedIn = false; var offers = true; var relay = true }

  func menu(_ rec: Rec) -> AppMenu {
    let m = AppMenu()
    m.host = AppMenu.Host(
      run: { rec.ran.append($0) }, companionOn: { rec.on }, signedIn: { rec.signedIn }, offersSignIn: { rec.offers }, hasRelay: { rec.relay })
    return m
  }

  func allItems(_ m: NSMenu) -> [NSMenuItem] {
    m.items.flatMap { [$0] + ($0.submenu.map(allItems) ?? []) }
  }

  @Test func settingsIsThereWithCommandCommaAndOpensSettings() throws {
    _ = NSApplication.shared
    let rec = Rec()
    let am = menu(rec)
    let built = am.build()
    let s = try #require(allItems(built).first { $0.title == "Settings\u{2026}" })
    #expect(s.keyEquivalent == ",")
    #expect(s.keyEquivalentModifierMask == .command)
    #expect(s.isEnabled || am.validateMenuItem(s))
    am.fire(s)
    #expect(rec.ran == [.settings])
  }

  @Test func viewReloadIsOnCommandRRunsReloadAndIsDimmedWithoutAWebWindow() throws {
    _ = NSApplication.shared
    let rec = Rec()
    var canReload = false
    let am = AppMenu()
    am.host = AppMenu.Host(
      run: { rec.ran.append($0) }, companionOn: { false }, signedIn: { false }, offersSignIn: { false }, hasRelay: { true },
      canReload: { canReload })
    let view = try #require(am.build().items.first { $0.title == "View" }?.submenu)
    let item = try #require(view.items.first)
    #expect(item.title == "Reload" && item.keyEquivalent == "r" && item.keyEquivalentModifierMask == .command)
    #expect(!am.validateMenuItem(item), "no web window in front: dimmed")
    canReload = true
    #expect(am.validateMenuItem(item))
    am.fire(item)
    #expect(rec.ran == [.reload])
  }

  func cmd(_ key: String) -> NSEvent {
    NSEvent.keyEvent(
      with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0, windowNumber: 0, context: nil, characters: key,
      charactersIgnoringModifiers: key, isARepeat: false, keyCode: 0)!
  }

  @Test func swiftUIRewritingTheSameMenuInPlaceIsPutRight() {
    _ = NSApplication.shared
    let rec = Rec()
    let am = menu(rec)
    let before = NSApp.mainMenu
    defer { NSApp.mainMenu = before }
    am.install()
    #expect(am.isInstalledIntact)
    // What SwiftUI did in the probe: the SAME NSMenu object, its items swapped for its own.
    let same = NSApp.mainMenu!
    for top in same.items { top.submenu?.removeAllItems() }
    same.items[0].submenu?.addItem(NSMenuItem(title: "Quit", action: nil, keyEquivalent: "q"))
    #expect(NSApp.mainMenu === same && !am.isInstalledIntact, "the identity check used to say this was fine")
    am.install()
    #expect(am.isInstalledIntact)
    #expect(NSApp.mainMenu?.performKeyEquivalent(with: cmd(",")) == true, "Cmd-comma reaches Settings again")
    #expect(rec.ran == [.settings])
  }

  @Test func signInAndSignOutShowOnlyWhenTheyApply() throws {
    _ = NSApplication.shared
    let rec = Rec()
    let am = menu(rec)
    let built = am.build()
    let signIn = try #require(allItems(built).first { $0.title == MacWords.connectThisMac })
    let signOut = try #require(allItems(built).first { $0.title == MacWords.signOutWindow })
    _ = am.validateMenuItem(signIn); _ = am.validateMenuItem(signOut)
    #expect(!signIn.isHidden && signOut.isHidden)
    rec.signedIn = true; rec.offers = false
    _ = am.validateMenuItem(signIn); _ = am.validateMenuItem(signOut)
    #expect(signIn.isHidden && !signOut.isHidden)
    // Relay down or page still loading: not signed in as far as we know, but the page has not said "signed out" either.
    rec.signedIn = false; rec.offers = false
    _ = am.validateMenuItem(signIn); _ = am.validateMenuItem(signOut)
    #expect(signIn.isHidden, "no Sign in while the page has not said the owner is signed out (audit D46)")
    rec.offers = true
    rec.signedIn = false; rec.relay = false
    #expect(!am.validateMenuItem(signIn), "no relay: Sign in is greyed, not hidden")
  }

}

@MainActor
@Suite("Setup screen", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct SetupScreenGuiTests {

}

@MainActor
@Suite("Which windows make Talos a Dock app", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct WindowPolicyGuiTests {
  /// A panel that is willing to be the main window (a floating overlay can be): the rule must still not count it.
  final class MainablePanel: NSPanel { override var canBecomeMain: Bool { true } }

}

/// Not an assertion suite: renders the Settings window's tabs, the setup screen and Help to PNG files so a person can look at
/// them. Runs only with TALOS_GUI_TESTS=1 and TALOS_SHOT_DIR (a folder). The controller is the safe scratch-HOME one.
@MainActor
@Suite("Screens to PNG", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled && ProcessInfo.processInfo.environment["TALOS_SHOT_DIR"] != nil))
struct ScreenShotTests {
  func shoot<V: View>(_ v: V, size: NSSize, to path: String) throws {
    _ = NSApplication.shared
    let host = NSHostingView(rootView: v.frame(width: size.width, height: size.height))
    let w = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
    w.appearance = NSAppearance(named: .aqua)
    w.contentView = host
    host.appearance = NSAppearance(named: .aqua)
    host.frame = NSRect(origin: .zero, size: size)
    host.layoutSubtreeIfNeeded()
    RunLoop.main.run(until: Date().addingTimeInterval(1.2))  // the sign-in command resolves off the main thread
    host.layoutSubtreeIfNeeded()
    let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
    host.cacheDisplay(in: host.bounds, to: rep)
    let png = try #require(rep.representation(using: .png, properties: [:]))
    try png.write(to: URL(fileURLWithPath: path))
  }

}
