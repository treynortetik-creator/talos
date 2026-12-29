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

  typealias L = WorkerPolicy.Live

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
