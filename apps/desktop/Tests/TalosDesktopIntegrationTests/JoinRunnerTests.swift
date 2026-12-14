import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The real runner against a fake `talos-app`: a script that prints what the real command prints (apps/bridge/src/join-cli.ts) and writes
/// down what it was given. No network, no key, no bridge.env.
@Suite("Join a server: running the command")
struct JoinRunnerTests {
  static let code = "AbCdEfGhIjKlMnOpQrSt_-"
  static let link = "https://relay.example.com/join#c=" + code

  struct Fake {
    let dir: String
    var exe: String { dir + "/talos-app" }
    var seen: String { dir + "/seen" }
    var stdinFile: String { dir + "/stdin" }
    var pidFile: String { dir + "/child.pid" }

    init() throws {
      dir = (TestTemp.base as NSString).appendingPathComponent("talos-join-fake-" + UUID().uuidString.prefix(8))
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      let script = """
        #!/bin/bash
        if [ "$FAKE_MODE" = hang ]; then trap '' TERM; sleep 60 & echo $! > "$(dirname "$0")/child.pid"; wait; exit 0; fi
        { printf 'ARGS:'; printf ' [%s]' "$@"; printf '\\n'; env | grep -E '^(CLAUDECODE|CLAUDE_CODE_|TALOS_APP_WORKER_NONCE|TMUX)' | sed 's/=.*//' | sort | sed 's/^/ENV:/'; } > "$(dirname "$0")/seen"
        case "$*" in *"--link -"*) IFS= read -r line; printf '%s' "$line" > "$(dirname "$0")/stdin" ;; esac
        case "$FAKE_MODE" in
          need_discard) echo '{"ok":false,"need":"discard_unfinished","why":"A change to this Mac'"'"'s server didn'"'"'t finish and can'"'"'t be finished on its own. Open Talos to clear it."}'; exit 1 ;;
          need_undo) echo '{"ok":false,"need":"undo","why":"This Mac'"'"'s key and its server don'"'"'t match. Undo the last server change."}'; exit 1 ;;
          need_rejoin) echo '{"ok":false,"need":"rejoin","why":"Join again with an invite from the server you want."}'; exit 1 ;;
          need_odd) echo '{"ok":false,"need":"something_new","why":"A newer command says no."}'; exit 1 ;;
          ok) echo '{"ok":true,"host":"relay.example.com","fp":"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"}' ;;
          noisy) echo "connecting to relay.example.com with $FAKE_CODE" >&2; echo "starting"; echo '{"ok":true,"host":"relay.example.com","fp":"x"}' ;;
          refused) echo '{"ok":false,"why":"This invite has expired. Ask the person who sent it for a new one."}'; exit 1 ;;
          replace) echo '{"ok":false,"need":"replace","current_host":"a.example.com","why":"This Mac is already connected to a.example.com. Switching it to relay.example.com disconnects it from there."}'; exit 1 ;;
          garbage) echo "Error: boom"; echo "    at main (/x/cli.js:1:1)"; exit 1 ;;
          leak) echo "bad code $FAKE_CODE https://relay.example.com/join#c=$FAKE_CODE" >&2; echo "oops $FAKE_CODE"; exit 1 ;;
        esac
        """
      try script.write(toFile: exe, atomically: true, encoding: .utf8)
      chmod(exe, 0o755)
    }

    func remove() { try? FileManager.default.removeItem(atPath: dir) }
    func stdinSeen() -> String { (try? String(contentsOfFile: stdinFile, encoding: .utf8)) ?? "" }
    func argsSeen() -> String { (try? String(contentsOfFile: seen, encoding: .utf8)) ?? "" }
  }

  static let polluted: [String: String] = [
    "PATH": "/usr/bin:/bin", "HOME": "/home/alex", "CLAUDECODE": "1", "CLAUDE_CODE_SESSION_ID": "0f1e2d3c", "CLAUDE_CODE_CHILD_SESSION": "1",
    "TALOS_APP_WORKER_NONCE": "n", "TMUX": "/tmp/x,1,0",
  ]

  func plan(_ s: String = JoinRunnerTests.link) throws -> JoinInvite.Plan {
    guard case .ready(let p) = JoinInvite.read(s) else { throw CocoaError(.fileReadUnknown) }
    return p
  }

  func run(_ mode: String, replace: Bool = false, timeout: Double = 20, plan p: JoinInvite.Plan? = nil) throws -> (JoinRun, Fake) {
    let f = try Fake()
    let env = Self.polluted.merging(["FAKE_MODE": mode, "FAKE_CODE": Self.code]) { a, _ in a }
    let r = JoinRunner.join(command: [f.exe], env: env, plan: try p ?? plan(), replace: replace, timeout: timeout)
    return (r, f)
  }

  @Test func okIsJoinedAndTheCommandGotTheNormalizedLink() throws {
    let (r, f) = try run("ok")
    defer { f.remove() }
    #expect(r.outcome == .joined(host: "relay.example.com", fp: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"))
    #expect(f.argsSeen().contains("ARGS: [join] [--link] [-] [--json]"), Comment(rawValue: f.argsSeen()))
    #expect(f.stdinSeen() == Self.link, "the link arrives on standard input")
    #expect(!f.argsSeen().contains(Self.code), "the code is never in the arguments")
  }

  @Test func hostAndCodeGoAsTheSameRebuiltLinkOnStandardInput() throws {
    let (r, f) = try run("ok", plan: try plan("relay.example.com " + Self.code))
    defer { f.remove() }
    #expect(r.outcome == .joined(host: "relay.example.com", fp: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"))
    #expect(f.argsSeen().contains("ARGS: [join] [--link] [-] [--json]"), Comment(rawValue: f.argsSeen()))
    #expect(!f.argsSeen().contains("--host") && !f.argsSeen().contains("--code") && !f.argsSeen().contains(Self.code))
    #expect(f.stdinSeen() == Self.link)
  }

  @Test func aCodeThatStartsWithADashIsOnStandardInputToo() throws {
    let dashed = "-" + String(Self.code.dropFirst())
    let (_, f) = try run("ok", plan: try plan("relay.example.com " + dashed))
    defer { f.remove() }
    #expect(f.stdinSeen() == "https://relay.example.com/join#c=" + dashed)
    #expect(!f.argsSeen().contains(dashed))
  }

  @Test func eachNeedTheCommandAsksForIsMapped() throws {
    for (mode, want) in [
      ("need_discard", JoinOutcome.needsDiscard(why: "A change to this Mac's server didn't finish and can't be finished on its own. Open Talos to clear it.")),
      ("need_undo", .needsUndo(why: "This Mac's key and its server don't match. Undo the last server change.")),
      ("need_rejoin", .needsRejoin(why: "Join again with an invite from the server you want.")),
      ("need_odd", .unknownNeed(why: "A newer command says no.")),
    ] {
      let (r, f) = try run(mode)
      defer { f.remove() }
      #expect(r.outcome == want, Comment(rawValue: mode))
    }
  }

  /// Clearing an unfinished change stands alone: no invite, no --replace, no --undo, and nothing on standard input.
  @Test func discardRunsAloneWithNothingElse() throws {
    let f = try Fake()
    defer { f.remove() }
    let r = JoinRunner.discard(command: [f.exe], env: Self.polluted.merging(["FAKE_MODE": "ok"]) { a, _ in a })
    #expect(r.outcome == .joined(host: "relay.example.com", fp: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"))
    #expect(f.argsSeen().contains("ARGS: [join] [--discard-unfinished] [--json]"), Comment(rawValue: f.argsSeen()))
    #expect(f.stdinSeen().isEmpty)
    #expect(!f.argsSeen().contains("--link") && !f.argsSeen().contains("--replace") && !f.argsSeen().contains("--undo"))
  }

  @Test func replaceIsPassedOnlyWhenAsked() throws {
    let (_, f1) = try run("ok")
    defer { f1.remove() }
    #expect(!f1.argsSeen().contains("--replace"))
    let (_, f2) = try run("ok", replace: true)
    defer { f2.remove() }
    #expect(f2.argsSeen().contains("[--replace] [--json]"))
  }

  @Test func noSessionMarkerReachesTheCommand() throws {
    let (_, f) = try run("ok")
    defer { f.remove() }
    let seen = f.argsSeen()
    #expect(seen.contains("ARGS:"), "the fake ran")
    #expect(!seen.contains("ENV:"), Comment(rawValue: "a marker reached it: " + seen))
  }

  @Test func aNoIsItsSentence() throws {
    let (r, f) = try run("refused")
    defer { f.remove() }
    #expect(r.outcome == .refused(why: "This invite has expired. Ask the person who sent it for a new one."))
  }

  @Test func switchingIsAskedNotDone() throws {
    let (r, f) = try run("replace")
    defer { f.remove() }
    guard case .needsReplace(let current, _) = r.outcome else { Issue.record("outcome: \(r.outcome)"); return }
    #expect(current == "a.example.com")
  }

  @Test func strayLinesBeforeTheAnswerAreFine() throws {
    let (r, f) = try run("noisy")
    defer { f.remove() }
    #expect(r.outcome == .joined(host: "relay.example.com", fp: "x"))
    #expect(!r.details.contains(Self.code), "the details are free of the code")
  }

  @Test func garbageIsUnreadableAndNeverTheAnswer() throws {
    let (r, f) = try run("garbage")
    defer { f.remove() }
    #expect(r.outcome == .unreadable)
  }

  @Test func theCopiedDetailsHoldNoCode() throws {
    let (r, f) = try run("leak")
    defer { f.remove() }
    #expect(r.outcome == .unreadable)
    #expect(!r.details.contains(Self.code), Comment(rawValue: r.details))
    #expect(r.details.contains(JoinRedact.mark))
    #expect(r.details.contains("Exit code 1"))
  }

  /// The command and its child both ignore the polite stop, so only the time limit's second, hard stop of the whole group ends the child.
  /// The limit runs from the spawn, and the fake must get as far as ignoring the polite stop and starting its child before it falls:
  /// on a loaded machine a shell takes seconds to start, so the limit is stretched by `waitScale` like every other wait here.
  @Test func aHangingCommandTimesOutAndEverythingItStartedEnds() throws {
    let (r, f) = try run("hang", timeout: 4 * waitScale)
    defer { f.remove() }
    #expect(r.outcome == .timedOut)
    #expect(r.details.contains("took too long"))
    let pid = try #require(waitedPid(f), "the fake never wrote its child pid")
    #expect(waitUntil { kill(pid, 0) != 0 }, "the command's child kept running after the limit")
  }

  func waitedPid(_ f: Fake) -> pid_t? {
    var pid: pid_t?
    _ = waitUntil(timeout: 5) {
      pid = (try? String(contentsOfFile: f.pidFile, encoding: .utf8)).flatMap { pid_t($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
      return pid != nil
    }
    return pid
  }

  @Test func aCommandThatIsNotThereCannotRun() throws {
    let r = JoinRunner.join(command: ["/nonexistent/talos-app"], env: Self.polluted, plan: try plan(), replace: false, timeout: 5)
    #expect(r.outcome == .cannotRun)
  }

  @Test func undoRunsTheUndoCommand() throws {
    let f = try Fake()
    defer { f.remove() }
    let r = JoinRunner.undo(command: [f.exe], env: Self.polluted.merging(["FAKE_MODE": "ok"]) { a, _ in a })
    #expect(r.outcome == .joined(host: "relay.example.com", fp: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"))
    #expect(f.argsSeen().contains("ARGS: [join] [--undo] [--json]"), Comment(rawValue: f.argsSeen()))
  }
}
