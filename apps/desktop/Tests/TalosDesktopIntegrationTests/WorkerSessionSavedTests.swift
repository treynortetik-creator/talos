import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// A thread session and Claude Code's rule about saved conversations (Main's rule, `SessionTranscript`): a conversation file is
/// written only after the first message or an `/exit`, so a session nobody typed in has none and `--resume` of it is refused. The
/// fake (`worker-unsaved.sh`) plays the CLI's two refusals; the tmux server is real and private.
@Suite("A thread session nobody has typed in", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerSessionSavedTests {
  final class R {
    let r: WorkerRig
    let audit: String
    init(_ extra: [String: String] = [:], configDir: Bool = false) throws {
      r = try WorkerRig(scenario: "worker-unsaved.sh", extraEnv: extra)
      audit = r.root + "/audit.log"
      r.env["FAKE_STATE_DIR"] = r.root + "/state"
      if configDir { r.env["CLAUDE_CONFIG_DIR"] = r.root + "/cfg" }
      r.makeManager()
      let path = audit
      r.mgr.tune { $0.auditLogPath = path }
      r.mgr.startTicking()
    }
    var log: String { (try? String(contentsOfFile: audit, encoding: .utf8)) ?? "" }
    /// The thread's session is up for the `n`th time and has its message; its session id. (The message first: a crash while one
    /// is still owed restarts the session at once, and a test would never see it parked.)
    func up(_ n: Int, typed: Int? = nil) throws -> String {
      #expect(r.wait(15) { r.liveCount("trip") == n }, "start \(n): \(r.why("trip")) \(r.starts) audit: \(log)")
      #expect(r.wait(10) { r.typedLines.count == typed ?? n }, "the messages typed so far: \(r.typedLines)")
      return try #require(r.entry("trip")?.session_id)
    }
    /// The session crashes (its process is killed) and is parked; the next message starts it again.
    func crashThenMessage() throws {
      try crash()
      try r.wake("trip")
    }
    func crash() throws {
      let pid = try #require(r.entry("trip")?.pane_pid)
      #expect(pid > 1)
      kill(pid, SIGKILL)
      #expect(r.wait(10) { r.state("trip") == "parked" }, "\(r.why("trip"))")
    }
    /// Starts (or starts again) the session with no message for it: the owner's Resume in the window. Nothing is typed into it.
    func startQuiet() throws { try r.wake("trip", action: "resume", ids: []) }
    /// A conversation file for `id`, in `claudeDir`, under the folder name `folder` (the exact one unless a test says otherwise).
    func save(_ id: String, claudeDir: String, folder: String? = nil, lines: String = "{\"type\":\"user\"}\n") throws {
      let f = claudeDir + "/projects/" + (folder ?? SessionTranscript.projectFolderName(r.agentDir)) + "/" + id + ".jsonl"
      try FileManager.default.createDirectory(atPath: (f as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      try lines.write(toFile: f, atomically: true, encoding: .utf8)
    }
    var home: String { r.root + "/home/.claude" }
    /// The argv of the fake's start `i` (from 0); empty when there was no such start, so a failed test says so instead of trapping.
    func start(_ i: Int) -> String { r.starts.indices.contains(i) ? r.starts[i] : "" }
  }

  /// A file under another folder's name is still this session's (the id is a UUID): `--resume`, so the CLI gives its plain resume
  /// error and the thread stops as `resume_missing` with the id kept, never a quiet new conversation under the old id.
  @Test func aFileUnderAnotherFolderNameIsResumedNotStartedOver() throws {
    let t = try R()
    defer { t.r.teardown() }
    try t.startQuiet()  // no turn: only a file found under the other name can make this resume
    let sid = try t.up(1, typed: 0)
    try t.save(sid, claudeDir: t.home, folder: "-home-alex-somewhere-else", lines: "{\"type\":\"user\"}\n{\"type\":\"assistant\"}\n")
    try t.crashThenMessage()
    #expect(t.r.wait(10) { t.r.state("trip") == "failed" }, "\(t.r.why("trip"))")
    #expect(t.r.entry("trip")?.error?.code == "resume_missing" && t.r.entry("trip")?.session_id == sid)
    #expect(t.r.starts.count == 2 && t.start(1).contains("--resume \(sid)"), "\(t.r.starts)")
    #expect(!t.log.contains("session_not_saved"), "audit: \(t.log)")
  }

  /// A refused start does not lose the message that asked for it.
  @Test func theMessageSurvivesARefusedStart() throws {
    let t = try R(["FAKE_REFUSE_SESSION_ID": "2"])
    defer { t.r.teardown() }
    try t.startQuiet()
    let sid = try t.up(1, typed: 0)
    try t.crashThenMessage()
    #expect(try t.up(2, typed: 1) == sid)
    #expect(t.r.starts.count == 3 && t.start(2).contains("--resume \(sid)"), "\(t.r.starts)")
  }

  /// The review's hole (R1-1): a session that HAD a conversation and whose file is not found (deleted by retention, another
  /// config folder) must not come back quietly empty under the same id. It is resumed, the CLI says what it says, and the thread
  /// stops with the Start fresh choice.
  @Test func aSessionThatHadATurnAndLostItsFileIsResumedNotStartedOver() throws {
    let t = try R()
    defer { t.r.teardown() }
    try t.r.wake("trip")
    let sid = try t.up(1)  // a message was typed into it; this fake saves nothing, as if the file were gone
    #expect(t.r.wait(5) { t.r.entry("trip")?.hadTurn == true })
    try t.crashThenMessage()
    #expect(t.r.wait(10) { t.r.state("trip") == "failed" }, "\(t.r.why("trip")) \(t.r.starts)")
    #expect(t.r.entry("trip")?.error?.code == "resume_missing" && t.r.entry("trip")?.session_id == sid)
    #expect(t.r.starts.count == 2 && t.start(1).contains("--resume \(sid)"), "\(t.r.starts)")
    #expect(!t.log.contains("session_not_saved"), "audit: \(t.log)")
    t.r.ticksPass()
    #expect(t.r.starts.count == 2, "and it stays stopped")
  }
}
