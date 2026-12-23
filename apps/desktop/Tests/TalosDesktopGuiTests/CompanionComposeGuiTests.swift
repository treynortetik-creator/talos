import AppKit
import Foundation
import Testing
import TalosDesktopCore

@testable import TalosDesktop

/// QuickCompose with the new anchor and thread parameters (DESKTOP-COMPANION-SPEC section 8). Needs TALOS_GUI_TESTS=1.
/// Nothing here calls `show()`, which would activate the app: `prepareShow` is everything `show` does before the window comes up.
@MainActor
@Suite("Companion compose", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CompanionComposeGuiTests {
  func threadItem(_ id: String, _ name: String) -> [String: Any] { ["id": id, "name": name] }

  func signIn(_ list: [[String: Any]]) throws {
    _ = NSApplication.shared
    QuickCompose.shared.hasServerForTest = true  // the page is played by hand: no address is set
    UserDefaults.standard.removeObject(forKey: QuickCompose.lastThreadKey)
    WebController.shared.nativeMessage(.ready(signedIn: true, features: []))
    WebController.shared.nativeMessage(try #require(WebToNative.decode(["type": "threads", "items": list])))
  }

  func setThreads(_ list: [[String: Any]]) throws {
    WebController.shared.nativeMessage(try #require(WebToNative.decode(["type": "threads", "items": list])))
  }

  func cleanUp() {
    QuickCompose.shared.hasServerForTest = nil
    QuickCompose.shared.resetForTest()
    UserDefaults.standard.removeObject(forKey: QuickCompose.lastThreadKey)
    if let none = WebToNative.decode(["type": "threads", "items": [[String: Any]]()]) { WebController.shared.nativeMessage(none) }
    WebController.shared.nativeMessage(.ready(signedIn: false, features: []))
  }

  func popup() throws -> NSPopUpButton {
    func find(_ v: NSView) -> NSPopUpButton? { (v as? NSPopUpButton) ?? v.subviews.lazy.compactMap(find).first }
    let root = try #require(QuickCompose.shared.contentViewForTest())
    return try #require(find(root))
  }

  @Test func aKeptDraftKeepsItsThreadWhenAnotherEntryPointPreselectsOne() throws {
    cannotTakeTheKeyboard()
    try signIn([threadItem("work", "Work"), threadItem("home", "Home")])
    defer {
      cleanUp()
      QuickCompose.shared.dropPreviousAppForTest()  // a stray hand-back must not activate whatever app was in front
    }
    UserDefaults.standard.set("work", forKey: QuickCompose.lastThreadKey)  // the last thread used is not the draft's
    QuickCompose.shared.resetForTest()
    QuickCompose.shared.prepareShow(thread: nil)  // builds and fills the panel; it is never put on screen
    QuickCompose.shared.dropPreviousAppForTest()
    QuickCompose.shared.pickThreadForTest("home")
    QuickCompose.shared.setTextForTest("a draft for Home")
    QuickCompose.shared.panelForTest?.cancelOperation(nil)  // Esc: the draft is kept, with its thread
    QuickCompose.shared.prepareShow(thread: "work")  // the pencil or a tray row asks for Work
    #expect(QuickCompose.shared.textForTest == "a draft for Home", "Esc keeps the words")
    #expect(QuickCompose.shared.pickedThreadForTest == "home", "a message must never go to a different thread than it was written for")
    #expect(QuickCompose.shared.statusForTest == "Keeping your draft for Home.")
    #expect(QuickCompose.shared.sendEnabledForTest)
  }

  @Test func aTypedDraftWithNoRememberedThreadIsNeverRedirectedByARequest() throws {
    try signIn([threadItem("work", "Work"), threadItem("home", "Home")])
    defer { cleanUp() }
    QuickCompose.shared.resetForTest()
    QuickCompose.shared.setTextForTest("typed into a hidden panel")
    QuickCompose.shared.prepareShow(thread: "home")
    #expect(QuickCompose.shared.pickedThreadForTest == "work", "the request only applies to an empty field")
  }

  @Test func aDraftWhoseThreadLeftTheListSelectsNothingAndSendIsOff() throws {
    try signIn([threadItem("work", "Work"), threadItem("home", "Home")])
    defer { cleanUp() }
    let pop = try popup()
    pop.selectItem(withTitle: "Home")
    QuickCompose.shared.setTextForTest("for a thread that goes away")
    QuickCompose.shared.toggle()
    try setThreads([threadItem("work", "Work")])  // Home is gone
    QuickCompose.shared.prepareShow(thread: nil)
    #expect(QuickCompose.shared.pickedThreadForTest == nil, "no fall-through to item 0")
    #expect(!QuickCompose.shared.sendEnabledForTest)
    #expect(QuickCompose.shared.statusForTest.hasPrefix("That thread is gone"))
  }

}
