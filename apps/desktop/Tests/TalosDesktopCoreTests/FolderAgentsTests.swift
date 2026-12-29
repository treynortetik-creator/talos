import Foundation
import Testing

import TalosTestSupport
@testable import TalosDesktopCore

private func proc(
  _ pid: Int32, ppid: Int32 = 1, pgid: Int32? = nil, _ argv: [String], cwd: String? = "/home/alex/agent", env: [String: String] = [:], tty: Bool = true
) -> ProcessSnapshot {
  ProcessSnapshot(pid: pid, ppid: ppid, pgid: pgid ?? pid, startTime: Double(pid), argv: argv, env: env, cwd: cwd, hasTerminal: tty)
}

/// Two agents in one folder: an old kit's tmux on the default socket, with claude running in the agent folder, beside the app's own.
@Suite("Agents already running in the agent folder")
struct FolderAgentsTests {
  let dir = "/home/alex/agent"

  @Test func onlyAnInteractiveClaudeWhoseFolderIsTheAgentFolderItselfIsFound() {
    let table = [
      proc(100, ["claude", "--channels", "x"], cwd: dir), proc(101, ["claude"], cwd: dir + "/notes"), proc(102, ["claude"], cwd: "/home/alex/other"),
      proc(103, ["claude"], cwd: dir + "-two"), proc(104, ["bash"], cwd: dir), proc(105, ["claude"], cwd: nil),
      proc(106, ["claude", "-p", "summarise the inbox"], cwd: dir), proc(107, ["claude", "--print", "x"], cwd: dir),
      proc(108, ["claude", "--print=x"], cwd: dir), proc(109, ["claude"], cwd: dir + "/"),
    ]
    let found = FolderAgents.find(agentDir: dir, table: table, panes: [], ourPgids: [], selfPids: [])
    #expect(found.map(\.pid) == [100, 109], "a folder inside it, a sibling, another folder, a shell, an unreadable folder and every headless run are not it")
  }

  @Test func aClaudeThatLeadsItsOwnGroupIsStoppedAsAGroupAndOneUnderAnOldKitLauncherToo() {
    let own = FolderAgents.find(agentDir: dir, table: [proc(100, ["claude"])], panes: [], ourPgids: [], selfPids: [])
    #expect(own.first?.stop?.mode == .group)
    let bun = proc(40, ["bun", "--no-env-file", "run", "/c/apps/bridge/src/cli.ts", "start"])
    let underBun = FolderAgents.find(agentDir: dir, table: [bun, proc(41, ppid: 40, pgid: 40, ["claude"])], panes: [], ourPgids: [], selfPids: [], kitRoots: ["/c"])
    #expect(underBun.first?.stop?.mode == .group, "bun running cli.ts start is the kit's launcher")
    let script = proc(30, ["/bin/bash", "/home/alex/agent/start-talos.sh"])
    let underScript = FolderAgents.find(agentDir: dir, table: [script, proc(31, ppid: 30, pgid: 30, ["claude"])], panes: [], ourPgids: [], selfPids: [])
    #expect(underScript.first?.stop?.mode == .group)
  }

  @Test func aClaudeUnderAnyOtherLeaderIsStoppedAsItsOwnTreeNeverTheGroup() {
    // Claude Desktop's Code session: a `disclaimer` leader, then claude, which has helpers of its own
    let leader = proc(20, ["/usr/libexec/disclaimer", "claude"])
    let claude = proc(21, ppid: 20, pgid: 20, ["claude"])
    let helper = proc(22, ppid: 21, pgid: 20, ["/bin/sleep", "1"])
    let other = proc(23, ppid: 20, pgid: 20, ["/usr/bin/unrelated"])
    let found = FolderAgents.find(agentDir: dir, table: [leader, claude, helper, other], panes: [], ourPgids: [], selfPids: [])
    let stop = found.first?.stop
    #expect(found.map(\.pid) == [21] && stop?.mode == .tree)
    #expect(Set(stop?.members.map(\.pid) ?? []) == [21, 22], "the claude and what it started; the leader and its other child are not in it")
  }

  @Test func aMarkerThatWasNotAnsweredIsNeverNotOurs() {
    #expect(AttachOwnership.verdict(marker: .unknown, paneCwd: "/home/alex/other", agentDir: dir) == .unknown)
    #expect(AttachOwnership.read(status: 15, timedOut: true, stdout: "", stderr: "") == .unknown, "a timeout")
    #expect(AttachOwnership.read(status: 1, timedOut: false, stdout: "", stderr: "no server running on /tmp/tmux-501/talos") == .unknown)
    #expect(AttachOwnership.read(status: 1, timedOut: false, stdout: "", stderr: "no such session: =agent:") == .unknown)
    #expect(AttachOwnership.read(status: 127, timedOut: false, stdout: "", stderr: "") == .unknown)
    #expect(AttachOwnership.read(status: 1, timedOut: false, stdout: "", stderr: "invalid option: @talos_launch") == .absent, "tmux said there is none")
    #expect(AttachOwnership.read(status: 0, timedOut: false, stdout: "abc123\n", stderr: "") == .set("abc123"))
    #expect(AttachOwnership.read(status: 0, timedOut: false, stdout: "\n", stderr: "") == .absent)
  }

  @Test func aLookThatCouldNotBeMadeIsNeverNobodyThere() {
    let i = TakeoverCheck.Inputs(ourPgids: [], botPid: nil, bridgePid: nil, agents: nil, processes: [:], folderAgentsUnknown: true)
    let b = TakeoverCheck.check(i)
    #expect(b.map(\.resource) == [.folderUnknown])
    #expect(BlockedText.lines(b) == [BlockedText.folderUnknownLine])
    #expect(BlockedText.offersStartAnyway(b), "the owner's one-shot way on")
    #expect(!BlockedText.offersStopIt(b), "nothing is known, so nothing may be stopped")
    #expect(MacWords.forbiddenWords(in: BlockedText.folderUnknownLine).isEmpty)
  }

  @Test func aClaudeWhoseEnvironmentSaysItRunsOnTalosOwnSocketIsNeverListedWhateverTmuxAnswers() {
    let table = [proc(100, ["claude", "--name", "thread"], env: ["TMUX": "/private/tmp/tmux-501/talos,4242,0"])]
    #expect(FolderAgents.find(agentDir: dir, table: table, panes: [], ourPgids: [], selfPids: []).isEmpty, "no pane list at all, the variable alone")
    let elsewhere = [proc(100, ["claude", "--channels", "server:talos-app"], env: ["TMUX": "/private/tmp/tmux-501/default,4242,0"])]
    #expect(FolderAgents.find(agentDir: dir, table: elsewhere, panes: [], ourPgids: [], selfPids: []).map(\.pid) == [100])
    // the variable of an ancestor counts as well (a claude started by a shell inside the pane)
    let chain = [proc(50, ["bash"], env: ["TMUX": "/tmp/tmux-501/talos,1,0"]), proc(100, ppid: 50, ["claude"])]
    #expect(FolderAgents.find(agentDir: dir, table: chain, panes: [], ourPgids: [], selfPids: []).isEmpty)
  }
}
