import Foundation

/// An old setting the update would replace (`talos-app` / `install.sh` print it as `stale_hooks: [{file, event, command}]`).
public struct StaleHook: Equatable, Sendable {
  public var file: String
  public var event: String
  public var command: String
  /// false: the owner wrote it, so the update keeps it (`removable: false`).
  public var removable: Bool
  public init(file: String, event: String, command: String, removable: Bool = true) {
    (self.file, self.event, self.command, self.removable) = (file, event, command, removable)
  }
}

/// What "Update your agent folder" tells the owner before the yes: from the installer's exit 10 and, when it printed them, the JSON
/// fields `stale_hooks` and `drops_pairing`. Both are optional: their absence changes nothing.
public struct FolderUpdate: Equatable, Sendable {
  public var dir: String
  public var staleHooks: [StaleHook] = []
  /// nil: not said.
  public var dropsPairing: Bool? = nil
  /// The installer's own plain sentence about the pairing (`pairing_note`), when it wrote one.
  public var pairingNote: String? = nil
  /// The repair's own plan (`repair-agent-folder --json`) was asked for and could not be read (no bun, a timeout, no JSON): the card
  /// says so instead of listing nothing, which would hide a pairing the update drops.
  public var unreadable = false
  /// A JSON plan was found in the output.
  public var sawPlan = false
  public init(dir: String, staleHooks: [StaleHook] = [], dropsPairing: Bool? = nil, pairingNote: String? = nil, unreadable: Bool = false) {
    (self.dir, self.staleHooks, self.dropsPairing, self.pairingNote, self.unreadable) = (dir, staleHooks, dropsPairing, pairingNote, unreadable)
  }

  public static let unreadableLine = "Talos couldn\u{2019}t read what the update would change. Your notes and memory are kept."
  /// What losing a pairing means, in the owner's words (the installer's own sentence names files and a program).
  public static let pairingLine = "This folder was set up with its own phone connection. Using it with this app means your phone has to be connected again."

  /// The lines under the card's sentence, in plain words.
  public var lines: [String] {
    var out: [String] = []
    for h in staleHooks where h.removable { _ = h; out.append("An old Talos setting will be replaced.") }
    for h in staleHooks where !h.removable { _ = h; out.append("Kept: a setting you wrote.") }
    if dropsPairing == true { out.append(Self.pairingLine) }
    if unreadable { out.append(Self.unreadableLine) }
    return out
  }

  /// The sentence the adopt plan prints when pointing the folder at this app would drop a phone pairing (`talos-app adopt`, `pairing_note`
  /// in the repair's JSON): the line that says the folder's talos-app server used its own Talos home. Never the other lines of an output.
  public static func pairingSentence(in output: String) -> String? {
    for line in output.split(whereSeparator: \.isNewline) {
      let t = line.trimmingCharacters(in: .whitespaces)
      if t.hasPrefix("The talos-app server in "), t.contains(" used its own Talos home "), t.contains("phone pairing") { return t }
    }
    return nil
  }

  /// Reads the optional JSON from an installer or `talos-app` output: the first line that is a JSON object (or the whole text) holding
  /// either field. Anything else in the output is ignored.
  public static func parse(output: String, dir: String) -> FolderUpdate {
    var u = FolderUpdate(dir: dir)
    // the adopt dry run's plan lists them as text: "stale hook in <file> (<event>): <command>"
    for line in output.split(whereSeparator: \.isNewline) {
      let t = line.trimmingCharacters(in: .whitespaces)
      guard t.hasPrefix("stale hook in "), let open = t.range(of: " ("), let close = t.range(of: "): ", range: open.upperBound..<t.endIndex)
      else { continue }
      let h = StaleHook(
        file: String(t[t.index(t.startIndex, offsetBy: "stale hook in ".count)..<open.lowerBound]), event: String(t[open.upperBound..<close.lowerBound]),
        command: String(t[close.upperBound...]))
      if !u.staleHooks.contains(h) { u.staleHooks.append(h) }
    }
    var candidates = output.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { $0.hasPrefix("{") }
    candidates.append(output)
    for c in candidates {
      guard let d = c.data(using: .utf8), let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { continue }
      guard o["stale_hooks"] != nil || o["drops_pairing"] != nil else { continue }
      if let hooks = o["stale_hooks"] as? [[String: Any]] {
        for h in hooks {
          guard let f = h["file"] as? String, let e = h["event"] as? String, let c = h["command"] as? String else { continue }
          let hook = StaleHook(file: f, event: e, command: c, removable: h["removable"] as? Bool ?? true)
          if !u.staleHooks.contains(hook) { u.staleHooks.append(hook) }
        }
      }
      u.dropsPairing = o["drops_pairing"] as? Bool
      u.pairingNote = o["pairing_note"] as? String
      u.sawPlan = true
      break
    }
    // the adopt plan says it as a text line, not in JSON
    if u.dropsPairing == nil, let said = pairingSentence(in: output) {
      u.dropsPairing = true
      u.pairingNote = said
    }
    return u
  }
}

/// `talos-app repair-agent-folder <dir> --json` (one line): the entry really launches only when `verified` is true.
public struct RepairReport: Equatable, Sendable {
  public var ok: Bool
  public var verified: Bool
  /// One plain line for the owner, as the repair wrote it.
  public var why: String
  public init(ok: Bool, verified: Bool, why: String) { (self.ok, self.verified, self.why) = (ok, verified, why) }

  public static func parse(_ output: String) -> RepairReport? {
    for line in output.split(whereSeparator: \.isNewline).reversed() {
      let t = line.trimmingCharacters(in: .whitespaces)
      guard t.hasPrefix("{"), let d = t.data(using: .utf8), let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
        let ok = o["ok"] as? Bool
      else { continue }
      return RepairReport(ok: ok, verified: o["verified"] as? Bool ?? false, why: o["why"] as? String ?? "")
    }
    return nil
  }
}

/// Why setup stopped, in the owner's words, and which buttons fit. Pure. Only `network` retries by itself; everything else waits for
/// the owner. The raw words of an installer or updater are `log` and go to the setup log, never on screen.
public struct SetupFailure: Equatable, Sendable {
  public enum Kind: Equatable, Sendable {
    /// No internet: Talos checks again every few seconds.
    case network
    /// A download or install of Talos's own code stopped; Try again.
    case download
    /// The agent folder is from an older Talos (installer exit 10): Update it.
    case folderNeedsUpdate
    /// The installer would not use this folder.
    case folderRefused
    /// The update was run and did not finish or did not check out.
    case updateFailed
    /// Claude Code's version could not be checked or raised.
    case versionCheck
    /// The app's own python is not ready and the Mac has no other; Try again runs the copy again.
    case python
    /// A copy of Talos that this app did not make is on this Mac: the person says whether it is used.
    case copyFound
    /// Anything else that needs the owner.
    case needsChoice
    /// The installer answered something the app does not expect (a bad option, no terminal to ask on): a bug of the app's own. Report a bug.
    case other
  }

  public enum Primary: Equatable, Sendable { case tryAgain, updateIt, getFresh }

  public var kind: Kind
  public var dir: String?
  public var update: FolderUpdate?
  public var log: String
  public var heading: String
  public var sentence: String
  /// Extra plain lines under the sentence (what the update changes, what the repair said).
  public var lines: [String] = []

  public static let tryAgainLabel = "Try again"
  public static let updateItLabel = "Update it"
  public static let getFreshLabel = "Get a new copy"
  public static let useCopyLabel = "Use this copy"
  public static let chooseAnotherFolderLabel = "Choose another folder"
  public static let reportBugLabel = "Report a bug"
  public static let checksAgainNote = "Talos checks again every few seconds. You can also try now."

  public var retriesByItself: Bool { kind == .network }
  /// Only a stop that may be the internet gets the offline check (a folder problem is never the internet).
  public var mayBeNetwork: Bool { kind == .download || kind == .versionCheck || kind == .needsChoice }
  public var primary: Primary? {
    switch kind {
    case .folderNeedsUpdate: return .updateIt
    case .copyFound: return .getFresh
    case .folderRefused, .other: return nil
    default: return .tryAgain
    }
  }
  /// A folder is (part of) the problem, so the folder picker is offered.
  public var offersAnotherFolder: Bool { kind == .folderNeedsUpdate || kind == .folderRefused || kind == .updateFailed }
  public var primaryLabel: String? {
    switch primary {
    case .tryAgain: return Self.tryAgainLabel
    case .updateIt: return Self.updateItLabel
    case .getFresh: return Self.getFreshLabel
    case nil: return nil
    }
  }
  /// Every sentence this failure can put on screen.
  public var allText: [String] { [heading, sentence] + lines }

  // MARK: makers

  public static func network(log: String = "") -> SetupFailure {
    SetupFailure(
      kind: .network, log: log, heading: "You\u{2019}re offline",
      sentence: "Talos needs the internet for a few minutes. Nothing is lost.")
  }

  public static func download(log: String) -> SetupFailure {
    SetupFailure(
      kind: .download, log: log, heading: "Talos couldn\u{2019}t finish downloading",
      sentence: "Nothing is lost. Press Try again. If it stops again, use Report a bug.")
  }

  /// Both parts as one line, for where there is no heading.
  public var line: String { "\(heading). \(sentence)" }

  /// The app's own python could not be set up on a Mac that has no other. It comes inside the app and is copied, never downloaded, so the
  /// internet is never the cause. A cause the owner can do something about has its own sentence, told by the installer's words in `log`
  /// (`PythonInstaller.ensure`, `BundledPython.holdReason`).
  public static func python(log: String) -> SetupFailure {
    let sentence: String
    if log.contains(BundledPython.noSpace) {
      sentence = "A part it needs (Python) didn\u{2019}t fit on your Mac\u{2019}s disk. Free up some space, then press Try again."
    } else if log.contains("python did not answer within") {
      sentence = "A part it needs (Python) didn\u{2019}t answer. Your Mac may be asking you something about it. Answer that, then press Try again."
    } else if log.contains("it was still being set up when") {
      sentence = "A part it needs (Python) isn\u{2019}t set up yet. Wait a minute, then press Try again."
    } else if log.contains("The python inside this Talos") || log.contains("This copy of Talos does not pass") {
      sentence = "A part it needs (Python) can\u{2019}t be used from this copy of Talos. Install Talos again on your Mac."
    } else {
      sentence = "A part it needs (Python) couldn\u{2019}t be set up. Press Try again."
    }
    return SetupFailure(
      kind: .python, log: log, heading: "Talos couldn\u{2019}t finish getting ready", sentence: sentence + " If it stops again, use Report a bug.")
  }

  public static func versionCheck(log: String) -> SetupFailure {
    SetupFailure(
      kind: .versionCheck, log: log, heading: "Talos couldn\u{2019}t check Claude",
      sentence: "Nothing is lost. Press Try again. If it stops again, use Report a bug.")
  }

  public static func copyFound(dir: String) -> SetupFailure {
    SetupFailure(
      kind: .copyFound, dir: dir, log: "a recorded copy of Talos was not accepted: \(dir)", heading: "Which copy of Talos?",
      sentence: "There is a copy of Talos on this Mac already. Did you put it there yourself? Then you can use it. If not, get a new one. "
        + "The copy that is there stays as it is.", lines: [dir])
  }

  public static func needsChoice(log: String, sentence: String? = nil) -> SetupFailure {
    SetupFailure(
      kind: .needsChoice, log: log, heading: "Setup stopped",
      sentence: sentence ?? "Talos stopped before it finished, and nothing was deleted. Press Try again. If it stops again, use Report a bug.")
  }

  public static func other(log: String) -> SetupFailure {
    SetupFailure(
      kind: .other, log: log, heading: "Setup hit a problem",
      sentence: "Nothing was deleted. Press Report a bug. It shows you a file to send to the person who helps you with Talos.")
  }

  public static func folderNeedsUpdate(_ u: FolderUpdate, log: String) -> SetupFailure {
    SetupFailure(
      kind: .folderNeedsUpdate, dir: u.dir, update: u, log: log, heading: "Update your agent folder",
      sentence: "Your agent folder is from an older version of Talos. Update it to start. Your notes and memory are kept.", lines: u.lines)
  }

  public static func folderRefused(dir: String?, log: String) -> SetupFailure {
    let name = dir.map { ($0 as NSString).lastPathComponent }.flatMap { $0.isEmpty ? nil : $0 }
    return SetupFailure(
      kind: .folderRefused, dir: dir, log: log, heading: "Talos can\u{2019}t use this folder",
      sentence: "The folder\(name.map { " \u{201C}\($0)\u{201D}" } ?? "") has files in it that Talos doesn\u{2019}t recognize, so it left them alone. "
        + "Nothing was changed. Choose another folder.")
  }

  public static func updateFailed(dir: String?, why: String?, log: String) -> SetupFailure {
    SetupFailure(
      kind: .updateFailed, dir: dir, update: dir.map { FolderUpdate(dir: $0) }, log: log, heading: "Talos couldn\u{2019}t finish the update",
      sentence: "Your notes and memory were not deleted. Press Try again, or choose another folder.",
      lines: why.map { $0.isEmpty ? [] : [$0] } ?? [])
  }

  // MARK: from what ran

  /// A step of getting Talos's own code that stopped (`CloneProvisioner.Step.rawValue`, nil when it is not known).
  public static func fromProvisionStep(_ step: String?, log: String) -> SetupFailure {
    switch step {
    case "claude"?: return versionCheck(log: log)
    case "lookup"?, "clone"?, "verify"?, "dependencies"?: return download(log: log)
    default: return needsChoice(log: log)
    }
  }

  /// The installer's exit, for Create (`updating: false`) or for the update run (`updating: true`). Exit 10 is always "update it" (what
  /// the card lists comes from the repair's own plan, never from this text). Exit 1 is told by what the installer said: a folder with
  /// files of its own is refused; anything else (packages, network, kit copy, git, checks) is a
  /// stop to try again. Exit 2 (a bad option, no terminal to ask on) is the app's own bug.
  public static func fromInstaller(status: Int32?, stderr: String, timedOut: Bool, dir: String, updating: Bool) -> SetupFailure {
    if status == 10 { return folderNeedsUpdate(FolderUpdate(dir: dir), log: stderr) }
    if timedOut {
      return updating
        ? updateFailed(dir: dir, why: "It took too long and was stopped.", log: stderr)
        : needsChoice(log: stderr, sentence: "Setting up took too long and was stopped. Nothing was deleted. Press Try again. If it stops again, use Report a bug.")
    }
    if stderr.contains("is not empty and is not a Talos agent") { return folderRefused(dir: dir, log: stderr) }
    if status == 2 { return other(log: stderr) }
    if updating { return updateFailed(dir: dir, why: nil, log: stderr) }
    return needsChoice(log: stderr)
  }

  // MARK: the report sheet ("Report a bug" in setup)

  public static let reportTitle = "Report a bug"
  public static func reportBody(talosWindow: Bool) -> String {
    "Talos keeps a log of this setup. Send it to the person who gave you Talos: it says what stopped and why."
      + (talosWindow ? " The Talos window has a Report a bug button that can attach it." : "")
  }
  public static let reportShowFile = "Show the file"
  public static let reportOpenTalos = "Open the Talos window"
  public static let reportClose = "Close"
}
