import Foundation

/// "I have a copy of my agent" at the first start: what `scripts/unpack-folders.py` and `talos-app join --ask` answer, and the words.
public enum AgentRestore {
  /// What the check of a copy found.
  public struct Found: Equatable, Sendable {
    public var madeAt: Date
    /// The Talos server the agent used; nil: none, or one that ran on the old Mac itself.
    public var server: String?
    /// Folders outside the agent's own that threads worked in and that are not in the copy, by name.
    public var outside: [String]
    /// How many project folders are in it.
    public var projects: Int
    /// Those of them that go where macOS asks first: the name, and which folder of the home folder that is.
    public var asks: [Ask]
    /// Those of them that go to a place outside the home folder, with their whole path.
    public var places: [String]
    /// The places macOS did not let Talos use when it asked.
    public var refused: [String] = []
    public struct Ask: Equatable, Sendable {
      public var name: String
      public var place: String
      public init(name: String, place: String) {
        self.name = name
        self.place = place
      }
    }
    public init(madeAt: Date, server: String?, outside: [String] = [], projects: Int = 0, asks: [Ask] = [], places: [String] = []) {
      self.madeAt = madeAt
      self.server = server
      self.outside = outside
      self.projects = projects
      self.asks = asks
      self.places = places
    }
    /// The project folders that stay in the copy because of `refused`.
    public var kept: [String] { asks.filter { refused.contains($0.place) }.map(\.name) }
  }

  public enum Trouble: Equatable, Sendable {
    case notACopy, newer, damaged, full, denied, gone, noTools, other
    /// The person's own folder is in the way (they can rename it), or one inside a hidden folder.
    case exists(String?), existsInside(String?)
    /// `~/.config` or one of the scheduler's folders is a link.
    case link(String?)
    /// Schedules, settings, messages or keys of an earlier Talos are there; put aside only when the person presses for it.
    case oldSettings
    /// Folders stand where project folders of the copy go; renamed only when the person presses for it.
    case projectsThere([String])
    /// An agent is set up on this Mac: nothing is put aside, and there is no button for it.
    case agentHere(String?)
    /// A job of the earlier scheduler did not end within a minute, or something else of the earlier Talos goes on running.
    case jobRuns, talosRuns
  }

  public enum Line: Equatable, Sendable {
    case progress(Int)
    case good(Found)
    case done(leftOut: [String])
    /// nil: it was stopped.
    case failed(Trouble?)
  }

  public static func line(_ text: String) -> Line? {
    guard let o = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] else { return nil }
    if let why = o["failed"] as? String {
      switch why {
      case "stopped": return .failed(nil)
      case "not_a_copy": return .failed(.notACopy)
      case "newer": return .failed(.newer)
      case "damaged": return .failed(.damaged)
      case "full": return .failed(.full)
      case "denied": return .failed(.denied)
      case "gone": return .failed(.gone)
      case "exists": return .failed(.exists(o["name"] as? String))
      case "exists_inside": return .failed(.existsInside(o["name"] as? String))
      case "link": return .failed(.link(o["name"] as? String))
      case "old_settings": return .failed(.oldSettings)
      case "projects_there": return .failed(.projectsThere(o["name"] as? [String] ?? []))
      case "agent_here": return .failed(.agentHere(o["name"] as? String))
      case "job_runs": return .failed(.jobRuns)
      case "talos_runs": return .failed(.talosRuns)
      default: return .failed(.other)
      }
    }
    if o["good"] as? Bool == true {
      guard let at = (o["made_at"] as? String).flatMap({ ISO8601DateFormatter().date(from: $0) }) else { return .failed(.damaged) }
      return .good(
        Found(madeAt: at, server: o["server"] as? String, outside: o["outside"] as? [String] ?? [], projects: (o["projects"] as? NSNumber)?.intValue ?? 0,
          asks: (o["asks"] as? [[String]] ?? []).filter { $0.count == 2 }.map { .init(name: $0[0], place: $0[1]) }, places: o["places"] as? [String] ?? []))
    }
    if o["done"] as? Bool == true { return .done(leftOut: o["left_out"] as? [String] ?? []) }
    if let read = o["read"] as? NSNumber, let of = o["of"] as? NSNumber, of.int64Value > 0 {
      return .progress(min(99, Int(read.doubleValue / of.doubleValue * 100)))
    }
    return nil
  }

  /// Both scripts as one text: the app reads its sealed copies once and hands them over, so no file is read again.
  public static func program(pack: Data, unpack: Data) -> Data {
    Data(
      ("import base64, sys, types\nm = types.ModuleType(\"pack_folders\")\nsys.modules[\"pack_folders\"] = m\n"
        + "exec(compile(base64.b64decode(\"\(pack.base64EncodedString())\"), \"pack-folders.py\", \"exec\"), m.__dict__)\n").utf8) + unpack
  }

  /// The first line of `talos-app join --ask --json`: the page to sign in on, only on the server that was asked, and the four words.
  public static func ask(_ text: String, server: String) -> (page: URL, words: [String])? {
    guard let o = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any], let a = o["ask"] as? [String: Any],
      let words = a["words"] as? [String], words.count == 4, let page = (a["url"] as? String).flatMap(URL.init(string:)),
      let at = URL(string: server), page.scheme == "https", page.host == at.host, page.port == at.port, page.user == nil
    else { return nil }
    return (page, words)
  }

  /// `host` or `host:port` of a server's address.
  public static func host(_ server: String) -> String { server.replacingOccurrences(of: "https://", with: "") }

  public struct Device: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
  }

  /// `talos-app devices --json`.
  public static func devices(_ text: String) -> [Device]? {
    struct Answer: Codable { var devices: [Device] }
    return text.firstIndex(of: "{").flatMap { try? JSONDecoder().decode(Answer.self, from: Data(text[$0...].utf8)) }?.devices
  }

  // MARK: the words

  public static let haveCopy = "I have a copy of my agent"
  public static let panelMessage = "Choose the copy you made of your agent. Its name starts with \u{201C}talos\u{201D}."
  public static let panelButton = "Choose"
  public static let checking = "Checking the copy\u{2026}"
  public static let checkingBody = "Talos reads all of it to see that it is whole. Leave the drive plugged in."
  public static let bringing = "Bringing your agent back\u{2026}"
  public static let bringingBody = "Leave the drive plugged in. Nothing is changed until everything is there."
  public static let foundTitle = "Your agent is in this copy"
  public static func foundBody(_ f: Found, timeZone: TimeZone = .current) -> String {
    let d = DateFormatter()
    d.locale = Locale(identifier: "en_US")
    d.timeZone = timeZone
    d.dateStyle = .long
    d.timeStyle = .short
    let come = f.projects - f.kept.count
    return "Copied on \(d.string(from: f.madeAt)). Your agent\u{2019}s notes, conversations, messages, schedules and settings come back"
      + (come < 1 ? "." : come == 1 ? ", and a project folder." : ", and \(come) project folders.")
      + (AgentCopy.isOld(f.madeAt, now: Date()) ? " This copy is over a month old. Anything newer is only on the old Mac." : "")
      + (f.places.isEmpty ? "" : " Outside your home folder, Talos puts back \(AgentCopy.list(f.places)).")
      + (f.asks.count == f.kept.count ? "" : " macOS may ask whether Talos may use your \(places(f)).")
      + (f.server == nil ? "" : " Have your passkey and a connected phone or browser ready. Your phones and browsers stay connected.")
  }
  private static func places(_ f: Found) -> String {
    let names = Set(f.asks.map(\.place)).subtracting(f.refused).sorted()
    return names.joined(separator: " and ") + (names.count == 1 ? " folder" : " folders")
  }
  public static func refusedBody(_ names: [String]) -> String {
    "macOS does not let Talos put \(AgentCopy.list(names)) back. Nothing was changed."
  }
  public static func refusedWay(_ names: [String]) -> String {
    let it = names.count == 1 ? "it" : "them"
    return "To bring \(it) back too, turn the folder on for Talos in \(AgentCopy.filesAndFolders). Then press the button. Without that, your agent comes back and \(names.count == 1 ? "this folder stays" : "these folders stay") in your copy."
  }
  public static let notBack = "What does not come back"
  public static let keysTitle = "Saved keys and sign-ins"
  public static let keysBody = "Enter keys again, and sign in to your tools and websites."
  public static let outsideTitle = "Project folders outside your agent\u{2019}s folder"
  public static func outsideBody(_ names: [String]) -> String {
    "\(AgentCopy.list(names)). Copy \(names.count == 1 ? "it" : "them") yourself."
  }
  public static let hooksTitle = "Webhooks and other agents"
  public static let hooksBody = "Give each webhook a new secret, and link other agents again."
  public static let phonesTitle = "Your phones and browsers"
  public static let phonesBody = "Connect them again from the Talos menu under \u{201C}Use Talos on your phone\u{201D}."
  public static let next = "Your schedules stay paused until you turn them on. If you still have the old Mac, shut it down once your agent is back here. Next you sign in to Claude."
  public static let chooseAnother = "Choose another file"
  public static let bringBack = "Bring my agent back"
  public static let putAside = "Put the old ones aside and go on"
  public static let putAsideBody = "Talos can put them aside under a name with today\u{2019}s date and stop the old schedules. Nothing is deleted. Keys and devices from then are not used anymore."

  public static let rename = "Rename and go on"
  public static func renameBody(_ names: [String]) -> String {
    "Talos can rename \(names.count == 1 ? "the folder that is here" : "the folders that are here"), with \u{201C}old\u{201D} and today\u{2019}s date in the name, and put \(names.count == 1 ? "the one" : "those") from the copy in \(names.count == 1 ? "its" : "their") place. Nothing is deleted."
  }

  public static let troubleTitle = "Talos can\u{2019}t use this copy"
  public static let notMovedTitle = "Your agent is not back yet"
  public static func title(_ t: Trouble) -> String {
    switch t {
    case .notACopy, .newer, .damaged: return troubleTitle
    default: return notMovedTitle
    }
  }
  private static let newUser = "To bring your agent back on this Mac, add a new user in System Settings, Users & Groups, and open Talos there."
  public static func words(_ t: Trouble) -> String {
    switch t {
    case .notACopy: return "This file is not a copy that Talos can bring back by itself. If a text file lies beside it, that one has the steps."
    case .newer: return "A newer Talos made this copy. Download the newest Talos, then try again."
    case .damaged: return "This copy is damaged or not whole. Nothing on this Mac was changed. Choose another copy or make a new one on the old Mac."
    case .full: return "There is not enough free space on this Mac. Make room, then try again."
    case .denied: return "macOS did not let Talos use the file or a folder. Try again and press Allow when macOS asks."
    case .gone: return "Talos can\u{2019}t read the file anymore. Plug the drive in again, then try again."
    case .noTools: return "Talos is not ready for this yet. Wait a minute, then try again."
    case .exists(let name), .existsInside(let name):
      let what = name.map { "\u{201C}\($0)\u{201D}" } ?? "a folder of your agent"
      let next = t == .exists(name) ? "Rename or move it, then try again." : newUser
      return "This Mac already has \(what) where your agent would go. Nothing was changed. \(next)"
    case .link(let name):
      let what = name.map { "\u{201C}\($0)\u{201D}" } ?? "A folder"
      return "\(what) in your home folder is a link to another place, and Talos can\u{2019}t bring your agent back through a link. Nothing was changed. \(newUser)"
    case .oldSettings: return "This Mac still has schedules, settings, messages or conversations from an earlier Talos."
    case .projectsThere(let names):
      return "This Mac already has \(names.isEmpty ? "a folder" : AgentCopy.list(names)) where \(names.count > 1 ? "project folders" : "a project folder") of your agent would go. Nothing was changed."
    case .agentHere(let name):
      return "An agent is already set up on this Mac\(name.map { ", in \u{201C}\($0)\u{201D}" } ?? ""). Nothing was changed. \(newUser)"
    case .jobRuns: return "A schedule of the earlier Talos is still running. Nothing was changed. Wait until it is done, then try again."
    case .talosRuns: return "An earlier Talos is still running on this Mac. Nothing was changed. Restart the Mac, then try again."
    case .other: return "Something went wrong. Nothing on this Mac was changed. Try again."
    }
  }

  public static let askTitle = "Let this Mac take over"
  public static let askStarting = "Asking your Talos server\u{2026}"
  public static func askSignIn(_ host: String) -> String { "Sign in with your passkey in the browser page that opened (\(host))." }
  public static let askAnswer = "A phone or browser that is connected to your agent then asks you. Press Yes there if it shows these four words:"
  public static let askOpen = "Open the page again"
  public static let askNote = "The old Mac is disconnected as soon as you say yes."
  public static let askFailedTitle = "This Mac has not taken over yet"

  public static let backTitle = "Your agent is back"
  public static let devicesBody = "These phones and browsers are still connected. Remove any that you don\u{2019}t have anymore."
  public static let devicesUnread = "Talos can\u{2019}t show your phones and browsers right now. You find them in Settings, Account & devices."
  public static let devicesIphone = "If your iPhone says \u{201C}This is not your Mac\u{201D}, connect it again."
  public static let remove = "Remove"
  public static let removing = "Removing\u{2026}"
  public static let keep = "Keep"
  public static func removeQuestion(_ name: String) -> String { "Remove \u{201C}\(name)\u{201D}? It can\u{2019}t reach your agent anymore." }
  public static let removeFailed = "That did not work. Try again in a moment."
  public static func schedules(_ n: Int) -> String? {
    switch n {
    case 0: return nil
    case 1: return "Your schedule is paused. Turn it on under Schedules."
    default: return "Your \(n) schedules are paused. Turn each one on under Schedules, in one list."
    }
  }

  /// Packed folders that have no place on this Mac, such as a hidden one: by name, the first few.
  public static func leftOut(_ names: [String]) -> String? {
    if names.isEmpty { return nil }
    let more = names.count > 4 ? " and \(names.count - 3) more" : ""
    return "Not brought back: \(names.prefix(more.isEmpty ? 4 : 3).joined(separator: ", "))\(more). Still in your copy."
  }

  /// Where what an earlier Talos left is now. Finder does not show these folders by itself, so a button does.
  public static func asideLine(_ names: [String]) -> String? {
    if names.isEmpty { return nil }
    let place = names.count == 1 ? "a hidden folder" : "\(names.count) hidden folders"
    return "What the earlier Talos left is still on this Mac, in \(place) with \u{201C}old\u{201D} and the date in the name."
  }
  /// Folders of the person's that were renamed for a project folder: each is still in its old place.
  public static func renamedLine(_ paths: [String]) -> String? {
    if paths.isEmpty { return nil }
    let names = paths.map { ($0 as NSString).lastPathComponent }
    return names.count == 1
      ? "The folder that was here is now called \(AgentCopy.list(names))." : "The folders that were here are now called \(AgentCopy.list(names))."
  }
  /// Project folders whose old place is not on this Mac: where each is now, from the home folder.
  public static func elsewhereLine(_ paths: [String]) -> String? {
    if paths.isEmpty { return nil }
    let one = paths.count == 1, names = AgentCopy.list(paths.map { ($0 as NSString).lastPathComponent })
    let folder = paths.allSatisfy { $0.hasPrefix("Talos projects/") } ? "\u{201C}Talos projects\u{201D} in your home folder" : "your home folder"
    return "\(names) \(one ? "is" : "are") now in \(folder), because \(one ? "its" : "their") old place is not on this Mac. Your threads work there."
  }
  public static let showAside = "Show in Finder"

  /// Everything a screen can show, for the plain-words guard.
  public static var all: [String] {
    let troubles: [Trouble] = [.notACopy, .newer, .damaged, .full, .denied, .gone, .noTools, .other, .exists(nil), .exists("agent"), .link(nil), .link(".config"), .oldSettings, .projectsThere(["a"]), .projectsThere(["a", "b"]), .agentHere(nil), .agentHere("agent"), .jobRuns, .talosRuns]
    return [
      haveCopy, panelMessage, checking, checkingBody, bringing, bringingBody, foundTitle, foundBody(.init(madeAt: .init(timeIntervalSince1970: 0), server: "https://a.example.com", projects: 1, places: ["/a/b"])), notBack,
      keysTitle, keysBody, outsideTitle, outsideBody(["a"]), rename, renameBody(["a"]), renameBody(["a", "b"]), renamedLine(["a"]) ?? "", renamedLine(["a", "b"]) ?? "", refusedBody(["a"]), refusedWay(["a"]), refusedWay(["a", "b"]), elsewhereLine(["Talos projects/a"]) ?? "", elsewhereLine(["a", "b"]) ?? "", hooksTitle, hooksBody, phonesTitle, phonesBody, next, chooseAnother, bringBack, putAside, putAsideBody, askTitle, askStarting,
      askSignIn("a.example.com"), askAnswer, askOpen, askNote, askFailedTitle, backTitle, devicesBody, devicesUnread, devicesIphone,
      remove, removing, keep, removeQuestion("Phone"), removeFailed, schedules(1) ?? "", schedules(2) ?? "", leftOut(["a"]) ?? "", asideLine(["a"]) ?? "", asideLine(["a", "b"]) ?? "", showAside,
    ] + troubles.map(title) + troubles.map(words)
  }
}

/// The note that `scripts/unpack-folders.py` leaves when an agent was brought back, moved into place last: with it there, everything is.
/// Setup reads it until it ends (`OnboardingMarker.clear`). The old Mac's own settings file is never put in place.
public struct RestoredAgent: Codable, Equatable, Sendable {
  public struct Settings: Codable, Equatable, Sendable {
    public var host: String?
    public var auto_restart: Bool?
    public var start_session_on_launch: Bool?
    public var open_terminal_on_dialog: Bool?
    public var notify_thread: String?
    public var keep_awake_on_ac: Bool?
    public var awake_while_working: Bool?
    public var open_window_at_launch: Bool?
    public var auto_update: Bool?
    public var unstick_main: Bool?
    public var screen_any_app: Bool?
    public var hotkeys: DesktopConfig.Hotkeys?
    public init() {}
  }

  public var v: Int
  public var agent: String
  public var server: String?
  /// The main agent's conversation, when it came back too.
  public var session: String?
  public var schedules: Int
  public var settings: Settings
  /// The packed folders that did not come back, by name.
  public var left_out: [String]?
  /// What an earlier Talos had here and was put aside: the new names, from the home folder.
  public var put_aside: [String]?
  /// The person's own folders that were renamed for a project folder: the new names, from the home folder.
  public var renamed: [String]?
  /// The project folders whose old place is not on this Mac: where they are, from the home folder.
  public var elsewhere: [String]?
  /// The devices that were connected when this Mac took over: the list on the last screen (this Mac's own window comes later).
  public var devices: [AgentRestore.Device]?

  public static func path(home: String) -> String { AutoSetup.appFolder(home: home) + "/restored-agent.json" }
  public static func load(home: String) -> RestoredAgent? {
    guard let d = FileManager.default.contents(atPath: path(home: home)), let r = try? JSONDecoder().decode(RestoredAgent.self, from: d),
      r.v == 1, r.agent.hasPrefix(home + "/"), FileManager.default.fileExists(atPath: r.agent)  // else it is about an agent that is gone
    else { return nil }
    return r
  }
  public func save(home: String) {
    try? JSONEncoder().encode(self).write(to: URL(fileURLWithPath: Self.path(home: home)), options: .atomic)
  }
  public static func clear(home: String) { try? FileManager.default.removeItem(atPath: path(home: home)) }

  /// The owner's plain switches and the conversation, laid over the settings of a new install.
  public func apply(to c: inout DesktopConfig) {
    if let v = settings.host.flatMap(DesktopConfig.Host.init(rawValue:)) { c.host = v }
    if let v = settings.auto_restart { c.autoRestart = v }
    if let v = settings.start_session_on_launch { c.startSessionOnLaunch = v }
    if let v = settings.open_terminal_on_dialog { c.openTerminalOnDialog = v }
    if let v = settings.notify_thread { c.notifyThread = v }
    if let v = settings.keep_awake_on_ac { c.keepAwakeOnAC = v }
    if settings.awake_while_working == true { c.awakeMode = .working }
    if let v = settings.open_window_at_launch { c.openWindowAtLaunch = v }
    if let v = settings.auto_update { c.autoUpdate = v }
    if let v = settings.unstick_main { c.unstickMain = v }
    if settings.screen_any_app == false { c.screenAnyApp = false }
    if let keys = settings.hotkeys, let compose = try? HotkeySpec.parse(keys.compose), let capture = try? HotkeySpec.parse(keys.capture), compose != capture {
      c.hotkeys = keys
    }
    if let id = session, UUID(uuidString: id) != nil { c.session = .init(id: id, conversationSeen: id) }
  }
}
