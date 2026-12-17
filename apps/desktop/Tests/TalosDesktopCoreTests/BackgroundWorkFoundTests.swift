import Foundation
import Testing
@testable import TalosDesktopCore

/// The background-work look a thread session's park reads (BackgroundWorkFound.swift) and the cap's choice (`WorkerPolicy.victims`).
@Suite("Background work under a session")
struct BackgroundWorkFoundTests {
  typealias P = BackgroundWork.Proc

  /// A real thread session's process table, read with `ps -o pid,ppid,ucomm,command` on 2026-11-15 (Claude Code 2.1.325, native install):
  /// the kernel names claude for its version file, its argv[0] is the `claude` link. Its MCP servers (python, node, bun), caffeinate, and
  /// one Bash tool command left running in the background (a waiter: zsh, and the `sleep` it runs). Pids as read; the home folder
  /// is replaced with /home/alex and the waiter's file name shortened.
  static let claudeArgv = ["/home/alex/.local/bin/claude", "--settings", "{}", "--dangerously-skip-permissions"]
  static let waiterArgv = [
    "/bin/zsh", "-c",
    "source /home/alex/.claude/shell-snapshots/snapshot-zsh-1794747873637-5wm62e.sh 2>/dev/null || true && \\builtin setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_BRACE_CCL NO_MAGIC_EQUAL_SUBST 2>/dev/null || true && { \\builtin unalias -- 'which'; \\builtin unset -f -- 'which'; } >/dev/null 2>&1 || true && eval 'until grep -q \"h20 exit=\" /tmp/claude-501/tasks/bwd5h811r.output 2>/dev/null; do sleep 15; done; sed '\"'\"'s/x/y/'\"'\"' a' < /dev/null && pwd -P >| /tmp/claude-bdd8-cwd",
  ]
  static let real: [P] = [
    P(pid: 43682, ppid: 2326, name: "2.1.325", argv: claudeArgv),
    P(pid: 28796, ppid: 43682, name: "caffeinate"),
    P(pid: 43857, ppid: 43682, name: "python3.12"),
    P(pid: 43858, ppid: 43682, name: "node", argv: ["/home/alex/.nvm/versions/node/v24.22.2/bin/node", "/home/alex/.nvm/versions/node/v24.22.2/lib/node_modules/rea-agents/scripts/mcp.js"]),
    P(pid: 43859, ppid: 43682, name: "bun", argv: ["/opt/homebrew/bin/bun", "run", "--cwd", "/home/alex/talos/apps/bridge", "--silent", "src/server.ts"]),
  ]
  static let waiter: [P] = [P(pid: 12726, ppid: 43682, name: "zsh"), P(pid: 66235, ppid: 12726, name: "sleep")]

  /// The native install is claude: its servers and caffeinate are not work. Read as anything else, every server would be, and no
  /// session would ever park.
  @Test func theNativeInstallsServersAreNotWork() {
    #expect(BackgroundWork.isClaude(Self.real[0]))
    #expect(BackgroundWork.wantsArgv("2.1.325"))
    #expect(BackgroundWork.found(Self.real, pane: 43682, argv: { _ in nil }) == .none)
  }

  @Test func aBackgroundBashCommandIsWorkAndItsCommandIsShown() {
    let f = BackgroundWork.found(Self.real + Self.waiter, pane: 43682) { $0 == 12726 ? Self.waiterArgv : nil }
    #expect(f.count == 1, "the waiter, once, at the top of its tree")
    #expect(f.first == String("until grep -q \"h20 exit=\" /tmp/claude-501/tasks/bwd5h811r.output 2>/dev/null; do sleep 15; done".prefix(60)))
    #expect((f.first?.count ?? 0) == 60)
    #expect(BackgroundWork.cutLine(f) == "Parked while 1 background task(s) were running: \(f.first ?? "").")
  }

  /// A version-named process that is not claude (its argv[0] names something else, or it cannot be read) is not taken for one.
  @Test func aVersionNameAloneIsNotClaude() {
    #expect(!BackgroundWork.isClaude(P(pid: 5, ppid: 1, name: "2.1.325", argv: ["/opt/tool/2.1.325"])))
    #expect(!BackgroundWork.isClaude(P(pid: 5, ppid: 1, name: "2.1.325", argv: nil)))
    #expect(BackgroundWork.isClaude(P(pid: 5, ppid: 1, name: "2.1.325", argv: ["/home/alex/.local/share/claude/versions/2.1.325"])))
    for name in ["2", "2.", ".1", "2.x.3", "v2.1.3", "２.1"] { #expect(!BackgroundWork.isVersionName(name), "\(name)") }
  }

  @Test func theCommandLine() {
    // the eval'd text, with a quote inside single quotes put back
    #expect(BackgroundWork.evalCommand("source x || true && eval 'echo '\"'\"'hi'\"'\"'' < /dev/null") == "echo 'hi'")
    #expect(BackgroundWork.evalCommand("echo no eval here") == nil)
    // a plain `-c` script, an argv, nothing readable, and hostile text: one line, no control characters, at most the limit
    #expect(BackgroundWork.command(argv: ["/bin/bash", "-c", "make test"], name: "bash") == "make test")
    #expect(BackgroundWork.command(argv: ["/usr/bin/python3", "serve.py"], name: "python3") == "/usr/bin/python3 serve.py")
    #expect(BackgroundWork.command(argv: nil, name: "zsh") == "zsh")
    #expect(BackgroundWork.command(argv: ["/bin/sh", "-c", "a\nb\u{1b}[2Jc\td"], name: "sh") == "a b [2Jc d")
    #expect(BackgroundWork.command(argv: ["/bin/sh", "-c", String(repeating: "é", count: 200)], name: "sh").count == 60)
    #expect(BackgroundWork.command(argv: ["/bin/sh", "-c", "   "], name: "sh") == "sh")
  }

  // MARK: the cap's choice

  typealias L = WorkerPolicy.Live

  @Test func theCapTakesAQuietSessionWithNoBackgroundWorkFirst() {
    let live = [
      L(threadId: "a", busy: false, lastActive: 10, background: true),  // the longest idle, but its work is running
      L(threadId: "b", busy: false, lastActive: 50),
      L(threadId: "c", busy: true, lastActive: 1),
    ]
    #expect(WorkerPolicy.planStart(live: live, maxLive: 3) == .parkThenStart("b"))
    #expect(WorkerPolicy.victims(live).map(\.threadId) == ["b"])
  }

  /// T7: a session with background work is never the cap's choice; when every quiet one has some, the start goes ahead over the limit.
  @Test func whenEveryQuietSessionHasBackgroundWorkNoneIsTakenAndTheStartGoesOverTheLimit() {
    let live = [
      L(threadId: "a", busy: false, lastActive: 30, background: true),
      L(threadId: "b", busy: false, lastActive: 20, background: true),
      L(threadId: "c", busy: true, lastActive: 1),
    ]
    #expect(WorkerPolicy.victims(live).isEmpty)
    #expect(WorkerPolicy.planStart(live: live, maxLive: 3) == .startOverLimit)
    #expect(WorkerPolicy.planStart(live: live, maxLive: 1) == .startOverLimit, "more than the cap is still full")
    // a busy one never, background or not: every slot busy is a hold, as before
    let allBusy = live.map { L(threadId: $0.threadId, busy: true, lastActive: $0.lastActive, background: $0.background) }
    #expect(WorkerPolicy.planStart(live: allBusy, maxLive: 3) == .hold)
    // room is room: no line, no over-limit
    #expect(WorkerPolicy.planStart(live: Array(live.prefix(2)), maxLive: 3) == .start)
    // one that has none is still taken first
    let withClean = live + [L(threadId: "d", busy: false, lastActive: 40)]
    #expect(WorkerPolicy.planStart(live: withClean, maxLive: 4) == .parkThenStart("d"))
  }

  /// The line the over-limit start posts, in the owner's words (the bridge's `busyLine` is the same text; a test there reads this file).
  @Test func theBusyLineIsPlain() {
    #expect(BackgroundWork.busyKind == "computer busy")
    #expect(BackgroundWork.busyLine.hasPrefix("Your computer is busy"))
    #expect(!BackgroundWork.busyLine.contains("/") && !BackgroundWork.busyLine.contains("cap"))
  }

  /// #1803, read from a real Mac (Claude Code 2.1.345): claude's own git helper, a `sh -c exec 3<&0; "$@" & watcher=$! ...` wrapper that
  /// runs `git ... fsmonitor--daemon run` and a second `sh` beside it. It lives for as long as the session, so it is never work: held as
  /// work it stops the switch to the SDK, Main's inbound and a park for ever.
  static let helperArgv = [
    "/bin/sh", "-c", "exec 3<&0; \"$@\" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper", "sh",
    "/usr/bin/git", "-c", "protocol.ext.allow=never", "-c", "core.safecrlf=false", "fsmonitor--daemon", "run",
  ]
  static let helper: [P] = [
    P(pid: 6705, ppid: 43682, name: "sh", argv: helperArgv), P(pid: 6707, ppid: 6705, name: "git", argv: ["/usr/bin/git", "-c", "core.safecrlf=false", "fsmonitor--daemon", "run"]),
    P(pid: 6708, ppid: 6705, name: "sh", argv: helperArgv),
  ]

  @Test func claudesOwnLongLivedGitHelperIsNotWork() {
    #expect(BackgroundWork.wantsArgv("sh") && BackgroundWork.wantsArgv("git"), "their argv is what tells the helper from a command")
    #expect(BackgroundWork.offenders(Self.real + Self.helper, panes: [43682]).isEmpty)
    #expect(BackgroundWork.found(Self.real + Self.helper, pane: 43682, argv: { _ in nil }) == .none)
    // under a plain shell pane too
    let pane = [P(pid: 500, ppid: 1, name: "zsh"), P(pid: 6705, ppid: 500, name: "sh", argv: Self.helperArgv)]
    #expect(BackgroundWork.offenders(pane, panes: [500]).isEmpty)
  }

  @Test func aBareGitHelperUnderAShellPaneIsIdle() {
    let git = ["/usr/bin/git", "-c", "core.safecrlf=false", "fsmonitor--daemon", "run"]
    #expect(BackgroundWork.offenders([P(pid: 500, ppid: 1, name: "zsh"), P(pid: 501, ppid: 500, name: "git", argv: git)], panes: [500]).isEmpty)
  }

  @Test func aRealCommandBesideTheHelperIsStillWork() {
    let f = BackgroundWork.found(Self.real + Self.helper + Self.waiter, pane: 43682) { $0 == 12726 ? Self.waiterArgv : nil }
    #expect(f.count == 1, "only the waiter")
    // a shell with no argv read, or any other `sh -c`, is work as before
    #expect(BackgroundWork.offenders(Self.real + [P(pid: 70, ppid: 43682, name: "sh")], panes: [43682]).count == 1)
    #expect(BackgroundWork.offenders(Self.real + [P(pid: 70, ppid: 43682, name: "sh", argv: ["/bin/sh", "-c", "sleep 600"])], panes: [43682]).count == 1)
    // narrow: the same wrapper around another command, a bare mention, another verb or a trailing argument is work
    let script = Self.helperArgv[2]
    let others: [[String]] = [
      ["/bin/sh", "-c", script, "sh", "/usr/bin/git", "-c", "a=b", "fsmonitor--daemon", "stop"],
      ["/bin/sh", "-c", script, "sh", "/usr/bin/make", "fsmonitor--daemon", "run"],
      ["/bin/sh", "-c", script, "sh", "/usr/bin/git", "fsmonitor--daemon", "run", "--extra"],
      ["/bin/sh", "-c", "sleep 600; git fsmonitor--daemon run", "sh", "/usr/bin/git", "fsmonitor--daemon", "run"],
      ["/bin/sh", "-c", "sleep 600", "fsmonitor--daemon"],
      // the spoof: claude's script as a prefix, then a build beside the git
      ["/bin/sh", "-c", "exec 3<&0; \"$@\" & make long-build; wait", "sh", "/usr/bin/git", "fsmonitor--daemon", "run"],
    ]
    for (n, a) in others.enumerated() {
      #expect(BackgroundWork.offenders(Self.real + [P(pid: 80 + Int32(n), ppid: 43682, name: "sh", argv: a)], panes: [43682]).count == 1, "\(a)")
    }
    for a in [["/usr/bin/git", "log", "fsmonitor--daemon"], ["/usr/bin/git", "fsmonitor--daemon", "stop"], ["/usr/bin/git", "status"]] {
      #expect(BackgroundWork.offenders([P(pid: 500, ppid: 1, name: "zsh"), P(pid: 90, ppid: 500, name: "git", argv: a)], panes: [500]).count == 1, "\(a)")
    }
  }
}
