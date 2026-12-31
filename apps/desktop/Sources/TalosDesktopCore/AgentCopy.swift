import Foundation

/// What the "copy of your agent" card in Mac settings says, state by state. The copy itself is `scripts/pack-folders.py --app`, which
/// prints one JSON line per step; this reads those lines. A name of a drive or a folder is only ever shown, never run.
public enum AgentCopy {
  /// The last copy that finished and was read back from the drive.
  public struct Last: Codable, Equatable, Sendable {
    public var at: Date
    /// The drive as macOS calls it, and where it was mounted.
    public var drive: String
    public var path: String
    public var leftOut: [String]
    public var broken: Int
    /// How many project folders went along; nil in a record from before they could.
    public var projects: Int?
    public init(at: Date, drive: String, path: String, leftOut: [String] = [], broken: Int = 0, projects: Int? = nil) {
      self.at = at
      self.drive = drive
      self.path = path
      self.leftOut = leftOut
      self.broken = broken
      self.projects = projects
    }
  }

  /// The threads' own folders outside the agent's, as the script's `--look` counted them.
  public struct Projects: Equatable, Sendable {
    /// Those that can go along, by name, and their size together.
    public var names: [String]
    public var bytes: Int64
    /// false: counting took too long, so they are larger than `bytes`.
    public var counted: Bool
    /// Those that can't go along whole: on another drive, not downloaded from iCloud, or not readable.
    public var named: [String]
    /// Those macOS keeps Talos out of, after a No.
    public var refused: [String]
    /// Whole paths of those in `names` that nobody opened yet, since macOS would ask: `bytes` is without them.
    public var unread: [String]
    public init(names: [String], bytes: Int64, counted: Bool = true, named: [String] = [], refused: [String] = [], unread: [String] = []) {
      self.names = names
      self.bytes = bytes
      self.counted = counted
      self.named = named
      self.refused = refused
      self.unread = unread
    }
    /// The tick's own state until the person sets it: on, but for more than 2 GB.
    public var suggested: Bool { counted && bytes <= 2_000_000_000 }
  }

  public static func projects(_ text: String) -> Projects? {
    guard let o = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any], let names = o["projects"] as? [String] else { return nil }
    return Projects(
      names: names, bytes: (o["bytes"] as? NSNumber)?.int64Value ?? 0, counted: o["counted"] as? Bool ?? false, named: o["named"] as? [String] ?? [],
      refused: o["refused"] as? [String] ?? [], unread: o["unread"] as? [String] ?? [])
  }

  /// The folders of the home folder that macOS asks about before a program may read what is inside, as the scripts name them (ASKS).
  public static func askedPlace(_ path: String, home: String) -> String? {
    guard path.lowercased().hasPrefix(home.lowercased() + "/") else { return nil }
    let top = path.dropFirst(home.count + 1).prefix { $0 != "/" }.lowercased()
    return ["desktop", "documents", "downloads"].contains(top) ? top : nil
  }

  public enum Failure: Equatable, Sendable {
    case full, tooBig, readOnly, denied, driveGone, check, inside, setup, onThisMac, noTools, other
    case unreadable(String?), missing(String?), damaged(String?)
  }

  public enum State: Equatable, Sendable {
    case idle
    /// `protected` nil: macOS could not say whether the drive asks for a password.
    case noPassword(drive: String, protected: Bool?)
    case running(drive: String, bytes: Int64, started: Date, checking: Bool)
    case stopping
    case stopped
    case notThere(drive: String)
    case failed(Failure)
  }

  /// One line of the script's answer.
  public enum Line: Equatable, Sendable {
    case copied(Int64)
    case checking
    case done(at: Date?, leftOut: [String], broken: Int, projects: Int)
    case failed(Failure)
  }

  /// What `diskutil info -plist` says of the chosen volume.
  public enum Volume: Equatable, Sendable {
    case onThisMac
    /// Whether it opens only with a password. nil: it does not say.
    case drive(password: Bool?)
  }

  /// A volume on the internal disk is this Mac. For the rest `FileVault` alone says whether there is a password: `Encryption` is
  /// also true for a volume that only the Mac's chip encrypts and that opens without one.
  public static func volume(_ info: [String: Any]) -> Volume {
    info["Internal"] as? Bool == true ? .onThisMac : .drive(password: info["FileVault"] as? Bool)
  }

  public static func line(_ text: String) -> Line? {
    guard let o = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] else { return nil }
    if o["done"] is String {
      let at = (o["made_at"] as? String).flatMap { ISO8601DateFormatter().date(from: $0) }
      return .done(at: at, leftOut: o["left_out"] as? [String] ?? [], broken: (o["broken"] as? NSNumber)?.intValue ?? 0,
        projects: (o["projects"] as? NSNumber)?.intValue ?? 0)
    }
    if let why = o["failed"] as? String { return .failed(failure(why, name: o["name"] as? String)) }
    if let n = o["copied"] as? NSNumber { return .copied(n.int64Value) }
    return o["checking"] as? Bool == true ? .checking : nil
  }

  /// "stopped" is not a failure and is read by the caller before this.
  static func failure(_ why: String, name: String?) -> Failure {
    switch why {
    case "full": return .full
    case "too_big": return .tooBig
    case "read_only": return .readOnly
    case "denied": return .denied
    case "drive_gone": return .driveGone
    case "check": return .check
    case "inside": return .inside
    case "setup": return .setup
    case "read": return .unreadable(name)
    case "missing": return .missing(name)
    case "damaged": return .damaged(name)
    default: return .other
    }
  }

  // MARK: the words

  public static let makeCopy = "Make a copy\u{2026}"
  public static let copyAgain = "Copy again"
  public static let tryAgain = "Try again"
  public static let stop = "Stop"
  public static let chooseDrive = "Choose a drive\u{2026}"
  public static let chooseAnother = "Choose another drive"
  public static let otherDrive = "Use another drive\u{2026}"
  public static let copyAnyway = "Copy anyway"
  public static let cancel = "Cancel"
  public static let howBack = "How to get it back"
  public static let openSystemSettings = "Open System Settings"
  public static let panelMessage = "Choose the drive for the copy of your agent"

  public static let what =
    "Saves your agent\u{2019}s notes and conversations, the messages kept on this Mac, schedules and settings to a drive you pick."
  public static let notIn =
    "Not in the copy: Talos\u{2019}s own keys and .env files, saved keys, sign-ins, the passwords your Mac keeps for you, website sign-ins in your agent\u{2019}s browser, and tools and skills you added to Claude yourself. Files with keys in your own folders, like .env, are in the copy too. Keys written in prompts, notes or messages can be as well. Keep the drive as safe as this Mac."
  /// Added while the Talos server is the one inside this app: only it has these.
  public static let notInOwnServer =
    "Pages your agent published are not in the copy, nor which messages you have read. Your threads and messages are in it."
  public static let eject = "Eject the drive before you unplug it."
  public static let keepIn = "Keep the drive plugged in and Talos open. You can keep working, but new messages may not be in this copy."
  public static let stoppedNote = "Stopped. The unfinished copy was removed."
  public static let stoppingNote = "Stopping\u{2026}"
  public static let checkingNote = "Checking the copy on the drive\u{2026}"
  public static let brokenNote = "Some files changed, disappeared or were damaged, so they may be broken or missing. Copy again later."
  public static let stayedNote = "Some things stayed on this Mac. The text file beside the copy lists them."
  public static let oldNote = "This copy is over a month old. Everything since then exists only on this Mac."

  public static func noPasswordTitle(_ drive: String, protected: Bool?) -> String {
    protected == false ? "\u{201C}\(drive)\u{201D} has no password." : "Talos can\u{2019}t tell if \u{201C}\(drive)\u{201D} has a password."
  }
  public static let noPasswordBody = "Without one, anyone who finds this drive can read what is in the copy: your messages, your agent\u{2019}s folder and any project folders, passwords in their .env files too."

  public static func notThereNote(_ drive: String) -> String {
    "\u{201C}\(drive)\u{201D} is not plugged in. Plug it in and unlock it, or choose another."
  }

  public static func copying(to drive: String) -> String { "Copying to \u{201C}\(drive)\u{201D}\u{2026}" }

  public static func progress(bytes: Int64, started: Date, now: Date) -> String {
    let size = ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    let minutes = Int(now.timeIntervalSince(started) / 60)
    return minutes < 1 ? "\(size) so far" : "\(size) so far \u{00B7} \(minutes) \(minutes == 1 ? "minute" : "minutes")"
  }

  public static let looking = "Looking for your project folders\u{2026}"

  /// "Take my project folders along (2 folders, 340 MB)"; without the size until all of them may be read.
  public static func takeProjects(_ p: Projects) -> String {
    let size = ByteCountFormatter.string(fromByteCount: p.bytes, countStyle: .file)
    let (folders, count) = p.names.count == 1 ? ("folder", "1 folder") : ("folders", "\(p.names.count) folders")
    guard p.unread.isEmpty else { return "Take my project \(folders) along (\(count))" }
    return "Take my project \(folders) along (\(count), \(p.counted ? "" : "more than ")\(size))"
  }

  /// Which folders the tick means, and what comes next when macOS would ask.
  public static func projectNames(_ p: Projects) -> String {
    "The \(p.names.count == 1 ? "folder" : "folders") your threads work in: \(list(p.names))."
      + (p.unread.isEmpty ? "" : " macOS may ask whether Talos may read \(p.names.count == 1 ? "it" : "them").")
  }
  /// The size came after the press, and the tick went off for it.
  public static let largeNote = "Your project folders are larger than 2 GB, so the tick is off now. Set it if you want them in the copy. Then press the button again."
  public static func refusedNote(_ names: [String]) -> String? {
    guard !names.isEmpty else { return nil }
    return "macOS does not let Talos read \(list(names)), so \(names.count == 1 ? "it stays" : "they stay") out of the copy. To change that, turn it on for Talos in \(filesAndFolders)."
  }
  static let filesAndFolders = "System Settings, Privacy & Security, Files and Folders"

  public static func namedNote(_ names: [String]) -> String? {
    guard !names.isEmpty else { return nil }
    let one = names.count == 1
    return "\(list(names)) can\u{2019}t go along: Talos can\u{2019}t copy \(one ? "it" : "them") whole from this Mac, for example because \(one ? "it is" : "they are") on another drive or still in iCloud. Copy \(one ? "that folder" : "those folders") yourself."
  }

  public static func withProjects(_ n: Int) -> String? {
    n < 1 ? nil : n == 1 ? "With your project folder." : "With your \(n) project folders."
  }

  /// The same once the copy is made.
  public static func projectsIn(_ n: Int) -> String? {
    n < 1 ? nil : n == 1 ? "Your project folder is in it." : "Your \(n) project folders are in it."
  }

  static func list(_ names: [String]) -> String {
    names.prefix(3).map { "\u{201C}\($0)\u{201D}" }.joined(separator: ", ") + (names.count > 3 ? " and \(names.count - 3) more" : "")
  }

  public static func leftOutNote(_ names: [String]) -> String? {
    guard !names.isEmpty else { return nil }
    return "Also not in it: \(list(names)). Copy \(names.count == 1 ? "that folder" : "those folders") yourself."
  }

  public static func failed(_ f: Failure) -> String {
    let lead = "The new copy did not finish"
    func named(_ n: String?) -> String { n.map { "\u{201C}\($0)\u{201D}" } ?? "a file" }
    switch f {
    case .full: return "\(lead). The drive is full. Choose a drive with more room."
    case .tooBig: return "\(lead): this drive can\u{2019}t hold a file that large. Use a drive set up for a Mac."
    case .readOnly: return "\(lead): Talos can\u{2019}t write to this drive. Use another drive."
    case .denied: return "\(lead): macOS did not let Talos use a folder or the drive."
    case .driveGone, .other: return "\(lead). An unfinished file may still be on the drive; the next copy removes it."
    case .check: return "\(lead): what arrived on the drive did not match. Try another drive."
    case .inside: return "That drive holds folders that are being copied. Pick another one."
    case .setup: return "\(lead): Talos did not find what it needs to copy."
    case .onThisMac: return "That folder is on this Mac, not on a drive. Pick a drive."
    case .noTools: return "\(lead): Talos could not start it. Apple\u{2019}s developer tools may be missing."
    case .unreadable(let n): return "\(lead): \(named(n)) could not be read."
    case .missing(let n): return "\(lead): \(named(n)) was not found. If it is on another drive, plug that in."
    case .damaged(let n): return "\(lead): \(named(n)) is damaged. Keep your last copy and ask for help."
    }
  }

  /// More than a month old: the line turns to a warning.
  public static func isOld(_ at: Date, now: Date, calendar: Calendar = .current) -> Bool {
    calendar.date(byAdding: .month, value: 1, to: at).map { $0 < now } ?? false
  }

  /// "Last copy: never", "Last copy: today, 2:20 PM, on “Backup”", "Last copy: December 3".
  public static func lastLine(_ last: Last?, now: Date, calendar: Calendar = .current) -> String {
    guard let last else { return "Last copy: never" }
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US")
    f.calendar = calendar
    f.timeZone = calendar.timeZone
    if calendar.isDate(last.at, inSameDayAs: now) {
      f.dateStyle = .none
      f.timeStyle = .short
      return "Last copy: today, \(f.string(from: last.at)), on \u{201C}\(last.drive)\u{201D}"
    }
    let sameYear = calendar.component(.year, from: last.at) == calendar.component(.year, from: now)
    f.setLocalizedDateFormatFromTemplate(sameYear ? "MMMMd" : "yMMMMd")
    return "Last copy: \(f.string(from: last.at))"
  }
}
