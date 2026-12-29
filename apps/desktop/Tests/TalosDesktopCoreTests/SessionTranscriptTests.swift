import Foundation
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

@Suite("Whether Claude Code has saved a conversation")
struct SessionTranscriptTests {
  static let id = "11111111-2222-4333-8444-555555555555"

  @Test func savedOnlyWhenTheFileIsThereUnderTheFolderAsGivenOrAsResolved() throws {
    let fm = FileManager.default
    let made = (TestTemp.base as NSString).appendingPathComponent("talos-tr-\(UUID().uuidString.prefix(8))")
    try fm.createDirectory(atPath: made, withIntermediateDirectories: true)
    let root = PathUtil.canonical(made)  // resolved once it exists (the temp folder is itself behind a link on macOS)
    defer { try? fm.removeItem(atPath: root) }
    let (claude, agent, link) = (root + "/claude", root + "/agent", root + "/link")
    try fm.createDirectory(atPath: agent, withIntermediateDirectories: true)
    try fm.createSymbolicLink(atPath: link, withDestinationPath: agent)
    #expect(!SessionTranscript.isSaved(sessionId: Self.id, folder: agent, claudeDir: claude), "nothing saved yet")
    let file = SessionTranscript.path(sessionId: Self.id, folder: agent, claudeDir: claude)
    try fm.createDirectory(atPath: (file as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    fm.createFile(atPath: file, contents: Data("{}\n".utf8))
    #expect(SessionTranscript.isSaved(sessionId: Self.id, folder: agent, claudeDir: claude))
    #expect(SessionTranscript.isSaved(sessionId: Self.id, folder: link, claudeDir: claude), "the CLI names it after the resolved folder")
    #expect(!SessionTranscript.isSaved(sessionId: "99999999-2222-4333-8444-555555555555", folder: agent, claudeDir: claude), "another id")
    #expect(SessionTranscript.isSaved(sessionId: Self.id, folder: root, claudeDir: claude), "found under any folder name: the id is the session")
    #expect(SessionTranscript.find(sessionId: Self.id, folder: agent, claudeDir: claude) == file, "the exact name first")
    #expect(!SessionTranscript.isSaved(sessionId: Self.id, folder: agent, claudeDir: root + "/other-claude"), "another config folder")
    #expect(SessionTranscript.liveId(pid: 4242, claudeDir: claude) == nil, "no file: it cannot be told")
    try fm.createDirectory(atPath: claude + "/sessions", withIntermediateDirectories: true)
    fm.createFile(atPath: claude + "/sessions/4242.json", contents: Data(#"{"pid":4242,"sessionId":"\#(Self.id)"}"#.utf8))
    #expect(SessionTranscript.liveId(pid: 4242, claudeDir: claude) == Self.id)
  }

  @Test func aFailedSaveOfTheMigrationIsReturnedNotSwallowed() throws {
    let fm = FileManager.default
    let dir = (TestTemp.base as NSString).appendingPathComponent("talos-mig-\(UUID().uuidString.prefix(8))")
    try fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer {
      chmod(dir, 0o700)
      try? fm.removeItem(atPath: dir)
    }
    var c = DesktopConfig.defaults
    c.launchTrust = 0
    try ConfigFile.save(c, to: dir + "/desktop.json")
    let before = fm.contents(atPath: dir + "/desktop.json")
    let read = LaunchTrustMigration.read(dir + "/desktop.json")
    #expect(read.migrated && read.config?.launchTrust == LaunchTrustMigration.version)
    #expect(fm.contents(atPath: dir + "/desktop.json") == before, "`read` writes nothing")
    chmod(dir, 0o500)
    let failed = LaunchTrustMigration.load(dir + "/desktop.json")
    #expect(failed.migrated && (getuid() == 0 || failed.saveError != nil), "the error comes back")
    chmod(dir, 0o700)
    let ok = LaunchTrustMigration.load(dir + "/desktop.json")
    #expect(ok.migrated && ok.saveError == nil && !LaunchTrustMigration.read(dir + "/desktop.json").migrated)
  }
}

@Suite("Whether a session has had a turn")
struct SessionHadTurnTests {
  static let id = "11111111-2222-4333-8444-555555555555"

  @Test func aThreadSessionsTurnBelongsToItsId() throws {
    var e = WorkersFile.Entry(threadId: "trip", cwd: "/home/alex/agent")
    #expect(!e.hadTurn, "no session")
    e.session_id = Self.id
    #expect(!e.hadTurn, "nothing typed")
    e.last_turn_at = "2026-11-01T00:00:00.000Z"
    #expect(e.hadTurn, "an older file: the time alone says so")
    e.turn_session = "99999999-2222-4333-8444-555555555555"
    #expect(!e.hadTurn, "the turn was another conversation's")
    e.turn_session = Self.id
    #expect(e.hadTurn)
    e.retireSessionId()
    e.session_id = "22222222-2222-4333-8444-555555555555"
    #expect(!e.hadTurn && e.previous_ids == [Self.id], "a new id starts with no turn, whatever the old one had")
    // the key is written only once set, read back as written, and a value of the wrong kind reads as none (never an unreadable file)
    let data = try JSONEncoder().encode(e)
    #expect(try JSONDecoder().decode(WorkersFile.Entry.self, from: data).turn_session == Self.id)
    let plain = try JSONEncoder().encode(WorkersFile.Entry(threadId: "trip", cwd: "/home/alex/agent"))
    #expect(!String(decoding: plain, as: UTF8.self).contains("turn_session"))
    var obj = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    obj["turn_session"] = 7
    let odd = try JSONDecoder().decode(WorkersFile.Entry.self, from: try JSONSerialization.data(withJSONObject: obj))
    #expect(odd.turn_session == nil && odd.session_id == e.session_id)
  }
}
