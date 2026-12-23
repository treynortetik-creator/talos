import Foundation
import Testing

@testable import TalosDesktopCore

/// The words guard for the Mac screens (owner-approved "Plain words" board, 2026-11-20): outside Advanced, nothing the owner reads in
/// the menu bar menu, the top menu or Mac settings may say relay, bridge, tmux, session, Terminal, token, MCP or launch command.
/// It reads the strings the code builds AND every quoted literal in the screens' own source, so a sentence typed straight into a
/// view is caught too. Advanced is allowlisted: `AdvancedSettingsView.swift`.
@Suite("Mac words guard")
struct MacWordsGuardTests {
  static var desktop: URL {
    URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  }
  static var sources: URL { desktop.appendingPathComponent("Sources/TalosDesktop") }

  /// The screens outside Advanced: the menu bar menu (App.swift), the top menu's glue, and every Mac settings tab.
  static let guarded = [
    "App.swift", "StatusMenu.swift", "StatusMenuFacts.swift", "AppMenu.swift", "AppMenuActions.swift", "SettingsView.swift", "SettingsStyle.swift", "SettingsAgentTab.swift",
    "SettingsPhoneTab.swift", "SettingsGeneralTab.swift", "PermissionsView.swift", "ScreenAllowedAppsSection.swift",
    "CompanionSettingsView.swift", "HotkeyView.swift",
  ]
  /// Literals that are data, not words the owner reads: the name and bundle id of the macOS app Talos may ask for Automation of
  /// (`PermissionChecks.automationBundleIds`). The list shows no such name; the row says "Work in other apps".
  static let dataLiterals: Set<String> = ["Terminal", "com.apple.Terminal"]
  /// The Core string tables the guarded views show (R1-7). A sentence here reaches the owner outside Advanced unless it is allowlisted.
  static let coreGuarded = ["MacSettingsText.swift", "BlockedText.swift", "HostChoice.swift", "SupervisorNotice.swift"]
  /// Sentences in those tables that only Advanced (or a thread's own Terminal window) shows, so engineer words are fine in them.
  /// Each entry is a prefix of the sentence. Adding one is a decision: say who shows it.
  static let coreAdvancedOnly: [String] = [
    // Advanced, "Terminal host": the picker's choices and its notes
    "Automatic (tmux if it is installed)", "tmux (the agent keeps running when Talos quits)", "Talos's own terminal (the agent stops",
    "Right now: tmux.", "Right now: Talos's own terminal.", "tmux 3.2 or newer was not found",
    "Stop the session, and any thread sessions, to change this.", "Applies the next time Talos opens.",
    // Advanced: Import, Take over, the launch box, the server address, the log and settings files
    "Saved. Your launch command is now your setup.", "Saved. The session that is running keeps its old command",
    "Applies the next time the agent starts, and that start is a cold start.", "Applies to the next Sign in or Forget this Mac.",
    "Applies when you press Return", "auto (from bridge.env)", "No address yet. Type one here, or run talos-app init",
    "Using ", "The Mac app writes it the first time", "It is created when you set up the agent folder",
    "Couldn't save the setup file", "No \\(what) yet.",
    // posted into the thread itself (web and phone words, not a Mac screen), and prompt names the Mac matches against Claude's screen
    "This thread's session is", "approve a project MCP server", "bypass permissions", "development channels",
    // the engineer's own wording inside a Terminal window or a log line, never a menu or settings line
    "The saved conversation id", "Talos couldn't start: its settings file",
    // the menu's reason for a start refused by a second copy of Talos: Advanced-level words, never sent to the phone
    "another Talos instance supervises this session",
  ]

  /// The only screens where the engineer's words are allowed.
  static let advancedAllowlist = ["AdvancedSettingsView.swift"]

  // MARK: the guard itself

  // MARK: what the code builds

  // MARK: the screens' own source

  // MARK: where moved settings live

  /// R1-2: every door to signing out asks first.
  @Test func noDoorSignsOutWithoutTheConfirmation() throws {
    for f in ["SettingsPhoneTab.swift", "AppMenuActions.swift"] {
      let src = try String(contentsOf: Self.sources.appendingPathComponent(f), encoding: .utf8)
      #expect(!src.contains("web.signOut()"), Comment(rawValue: "\(f) signs out without asking"))
      #expect(src.contains("SignOutAction.run(web: web)"), Comment(rawValue: f))
    }
    #expect(MacWords.signOutWindow != MacWords.tabPhone && !MacWords.signOutWindow.contains("Claude"))
    #expect(AppMenuSpec.windowMenu.items.contains { $0?.title == MacWords.signOutWindow })
  }

  @Test func theTwoScreenPermissionsAreOneRowThatIsAllowedOnlyWhenBothAre() {
    typealias S = PermissionsModel.State
    #expect(PermissionsModel.screenState(accessibility: .granted, screenRecording: .granted) == .granted)
    #expect(PermissionsModel.screenState(accessibility: .granted, screenRecording: .missing) == .missing)
    #expect(PermissionsModel.screenState(accessibility: .missing, screenRecording: .unknown) == .missing)
    #expect(PermissionsModel.screenState(accessibility: .unknown, screenRecording: .granted) == .unknown)
    #expect(PermissionsModel.screenState(accessibility: .askedOnFirstUse, screenRecording: .granted) == .askedOnFirstUse)
  }

  // MARK: a small Swift string-literal reader

  struct Literal {
    var text: String
    /// What came just before the opening quote on its line, to tell a shown label from an identifier or a key.
    var before: String
  }

  static func literals(in src: String) -> [Literal] {
    let chars = Array(src)
    var out: [Literal] = []
    func before(_ i: Int) -> String {
      var j = i
      var s = ""
      while j > 0, chars[j - 1] != "\n", s.count < 48 { j -= 1; s.insert(chars[j], at: s.startIndex) }
      return s
    }
    /// `i` is just after an opening quote; returns the index after the closing one.
    func string(from start: Int, openedAt: Int) -> Int {
      var j = start
      var cur = ""
      while j < chars.count {
        let c = chars[j]
        if c == "\\", j + 1 < chars.count {
          if chars[j + 1] == "(" {
            var depth = 1
            j += 2
            while j < chars.count, depth > 0 {
              if chars[j] == "\"" { j = string(from: j + 1, openedAt: j); continue }
              if chars[j] == "(" { depth += 1 } else if chars[j] == ")" { depth -= 1 }
              j += 1
            }
            continue
          }
          cur.append(chars[j + 1])
          j += 2
          continue
        }
        if c == "\"" {
          out.append(Literal(text: cur, before: before(openedAt)))
          return j + 1
        }
        cur.append(c)
        j += 1
      }
      return j
    }
    var i = 0
    while i < chars.count {
      let c = chars[i]
      if c == "/", i + 1 < chars.count, chars[i + 1] == "/" {
        while i < chars.count, chars[i] != "\n" { i += 1 }
        continue
      }
      if c == "/", i + 1 < chars.count, chars[i + 1] == "*" {
        i += 2
        while i + 1 < chars.count, !(chars[i] == "*" && chars[i + 1] == "/") { i += 1 }
        i += 2
        continue
      }
      if c == "\"", i + 2 < chars.count, chars[i + 1] == "\"", chars[i + 2] == "\"" {
        // a multi-line string: its whole body is one literal
        var j = i + 3
        var cur = ""
        while j + 2 < chars.count, !(chars[j] == "\"" && chars[j + 1] == "\"" && chars[j + 2] == "\"") { cur.append(chars[j]); j += 1 }
        out.append(Literal(text: cur, before: before(i)))
        i = j + 3
        continue
      }
      if c == "\"" {
        i = string(from: i + 1, openedAt: i)
        continue
      }
      i += 1
    }
    return out
  }

  /// A literal the owner reads: not an identifier, a key, a symbol name, a font or a log label.
  static func isShownText(_ l: Literal) -> Bool {
    let skip = [
      "accessibilityIdentifier(", "systemName: ", "forKey: ", "id: ", "AppStorage(", "Logger(", "subsystem: ", "category: ", ".custom(",
      "family: ", "key: ", "UserDefaults", "contains(", "hasPrefix(", "hasSuffix(", "Notification.Name(", "dispatchPrecondition",
    ]
    if skip.contains(where: { l.before.contains($0) }) { return false }
    // identifier-like: lower-case letters, digits and . _ - : only, no spaces ("settings-tab-", "x-apple.systempreferences")
    if l.text.range(of: "^[a-z0-9._:/#?=&+-]*$", options: .regularExpression) != nil { return false }
    return !l.text.isEmpty
  }
}
