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

  @Test func aClaudeIsFoundByItsProgramOrWhatAnInterpreterRuns() {
    #expect(FolderAgents.isClaude(["claude", "--channels", "x"]))
    #expect(FolderAgents.isClaude(["/home/alex/.local/bin/claude"]))
    #expect(FolderAgents.isClaude(["/bin/bash", "/opt/fake/claude", "--x"]), "a script's #! line puts the interpreter first")
    #expect(FolderAgents.isClaude(["node", "/x/claude"]))
    #expect(!FolderAgents.isClaude(["bun", "--no-env-file", "run", "/home/alex/clone/apps/bridge/src/cli.ts", "start"]))
    #expect(!FolderAgents.isClaude(["vim", "claude"]), "an editor with the word as an argument is not one")
    #expect(!FolderAgents.isClaude(["/bin/bash", "/home/alex/agent/start-talos.sh"]))
    #expect(!FolderAgents.isClaude([]))
  }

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

  @Test func aProgramNameOfAClaudeOrAnInterpreterOrAVersionIsReadFurther() {
    for c in ["claude", "node", "bun", "bash", "2.1.126", "1.0.3"] { #expect(FolderAgents.mayBeClaude(comm: c), Comment(rawValue: c)) }
    for c in ["Finder", "launchd", "Safari", "python", "zsh-helper", "x.y"] { #expect(!FolderAgents.mayBeClaude(comm: c), Comment(rawValue: c)) }
  }

  @Test func theAppsOwnGroupsAreNeverOthers() {
    let table = [proc(100, ["claude"]), proc(200, ["claude"]), proc(201, ppid: 200, pgid: 200, ["claude"])]
    let found = FolderAgents.find(agentDir: dir, table: table, panes: [], ourPgids: [100], selfPids: [])
    #expect(found.map(\.pid) == [200], "one entry per group")
  }

  // MARK: Talos's own thread sessions

  @Test func aThreadSessionOnTalosOwnTerminalSocketIsNeverListed() {
    let table = [proc(50, ["-zsh"]), proc(100, ppid: 50, ["claude", "--name", "thread"], cwd: dir)]
    let worker = TmuxPane(socket: "/private/tmp/tmux-501/talos", session: "w-trip", panePid: 50, cwd: dir)
    #expect(FolderAgents.find(agentDir: dir, table: table, panes: [worker], ourPgids: [], selfPids: []).isEmpty)
    // the same claude on another socket is an old kit's
    let other = TmuxPane(socket: "/private/tmp/tmux-501/default", session: "kit", panePid: 50, cwd: dir)
    #expect(FolderAgents.find(agentDir: dir, table: table, panes: [other], ourPgids: [], selfPids: []).map(\.pid) == [100])
  }

  @Test func aClaudeUnderTheAppItselfIsNotAnotherAgent() {
    let table = [proc(77, ["Talos"], cwd: "/"), proc(100, ppid: 77, ["claude"], cwd: dir)]
    #expect(FolderAgents.find(agentDir: dir, table: table, panes: [], ourPgids: [], selfPids: [77]).isEmpty)
  }

  @Test func theAppIsRecognisedAsTheParentEvenWhenTheTableLeavesItOut() {
    // the table keeps only claudes and interpreters, so the app (parent 77) is not in it
    let table = [proc(100, ppid: 77, ["claude"], cwd: dir)]
    #expect(FolderAgents.find(agentDir: dir, table: table, panes: [], ourPgids: [], selfPids: [77]).isEmpty)
    #expect(FolderAgents.find(agentDir: dir, table: table, panes: [], ourPgids: [], selfPids: [78]).map(\.pid) == [100])
  }

  // MARK: what Stop may signal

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

  @Test func theCardNamesWhereItRuns() {
    let table = [proc(50, ["-zsh"]), proc(100, ppid: 50, ["claude"])]
    let pane = TmuxPane(socket: "/private/tmp/tmux-501/default", session: "kit", panePid: 50, cwd: dir)
    let a = FolderAgents.find(agentDir: dir, table: table, panes: [pane], ourPgids: [], selfPids: [])
    #expect(a.first?.runsIn == "a background window named \u{201C}kit\u{201D}")
    let b = TakeoverCheck.check(.init(ourPgids: [], botPid: nil, bridgePid: nil, agents: nil, processes: [:], folderAgents: a))
    #expect(b.first?.message == "Another Talos agent is already running in this folder. It runs in a background window named \u{201C}kit\u{201D}.")
    let said = b.first?.message ?? ""
    #expect(MacWords.forbiddenWords(in: said).isEmpty)
  }

  @Test func theTmuxSessionAClaudeRunsInIsNamedOnAnySocket() {
    let table = [proc(50, ["-zsh"]), proc(100, ppid: 50, ["claude"])]
    let pane = TmuxPane(socket: "/private/tmp/tmux-501/default", session: "talos", panePid: 50, cwd: dir)
    let found = FolderAgents.find(agentDir: dir, table: table, panes: [pane], ourPgids: [], selfPids: [])
    #expect(found.first.map { $0.tmuxSocket == "default" && $0.tmuxSession == "talos" } == true)
  }

  @Test func paneListingsAreReadByTabAndOddRowsAreSkipped() {
    let out = "50\ttalos\t/home/alex/agent\nx\ta\t/b\n51\tmy session\t/home/alex/a b\n1\tinit\t/\nshort\n"
    let panes = TmuxPane.parse(socket: "/tmp/tmux-501/default", output: out)
    #expect(panes.map(\.panePid) == [50, 51])
    #expect(panes.last.map { $0.session == "my session" && $0.cwd == "/home/alex/a b" } == true)
  }

  @Test func aSessionIsOursOnlyWithItsLaunchMarkerAndInTheAgentFolder() {
    #expect(AttachOwnership.verdict(marker: .absent, paneCwd: dir, agentDir: dir) == .noMarker)
    #expect(AttachOwnership.verdict(marker: .set("abc"), paneCwd: "/home/alex/other", agentDir: dir) == .otherFolder("/home/alex/other"))
    #expect(AttachOwnership.verdict(marker: .set("abc"), paneCwd: dir, agentDir: dir) == .ours)
    #expect(AttachOwnership.verdict(marker: .set("abc"), paneCwd: nil, agentDir: dir) == .ours, "a folder that could not be read proves nothing")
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

  // MARK: the card

  @Test func anAgentInThisFolderBlocksWithThePlainCardAndNoStartAnyway() {
    let i = TakeoverCheck.Inputs(
      ourPgids: [], botPid: nil, bridgePid: nil, agents: nil, processes: [:], folderAgents: [FolderAgent(pid: 100, pgid: 100, cwd: dir)])
    let b = TakeoverCheck.check(i)
    #expect(b.map(\.resource) == [.folderAgent])
    #expect(BlockedText.lines(b) == ["Another Talos agent is already running in this folder."])
    #expect(BlockedText.offersStopIt(b))
    #expect(!BlockedText.offersStartAnyway(b), "a second agent in the folder is the very thing to avoid")
    #expect(BlockedText.stopItButton == "Stop it and continue" && BlockedText.cancelButton == "Cancel")
  }

  @Test func anEarlierTalosSessionIsNamedAsSuchAndOnlyStartAnywayIsOffered() {
    let known = TakeoverCheck.Blocker(resource: .strangeSession, holderPid: 100, sessionPid: 100, folder: "/home/alex/elsewhere")
    let b = TakeoverCheck.check(.init(ourPgids: [], botPid: nil, bridgePid: nil, agents: nil, processes: [:], known: [known]))
    #expect(b.map(\.resource) == [.strangeSession])
    let said = b.first?.message ?? ""
    #expect(said.hasPrefix("An earlier Talos agent is still running in the background in /home/alex/elsewhere"), Comment(rawValue: said))
    #expect(MacWords.forbiddenWords(in: said).isEmpty)
    #expect(!BlockedText.offersStopIt(b), "it may be Talos's own: never offered for Stop")
    #expect(BlockedText.offersStartAnyway(b) && BlockedText.startAnywayWarning(b).contains("Start anyway uses that agent"))
    #expect(b.first?.stop == nil)
  }

  @Test func anOwnGroupOrOneAlreadyNamedIsNotListedTwice() {
    let claude = ProcessSnapshot(pid: 100, ppid: 1, pgid: 100, startTime: 1, argv: ["claude", "--channels", "server:talos-app"], cwd: dir)
    let i = TakeoverCheck.Inputs(
      ourPgids: [300], botPid: nil, bridgePid: nil, agents: [AgentEntry(kind: "interactive", pid: 100, sessionId: nil, status: nil, cwd: dir)],
      processes: [100: claude], folderAgents: [FolderAgent(pid: 100, pgid: 100, cwd: dir), FolderAgent(pid: 300, pgid: 300, cwd: dir)])
    #expect(TakeoverCheck.check(i).map(\.resource) == [.channels])
  }

  /// The menu shows one answer to a blocked start: Stop it wins over Start anyway, and with neither the not-running card's own Try
  /// again is the answer. Never two at once.
  @Test func theMenuOffersOneAnswerToABlockedStart() {
    let folder = TakeoverCheck.check(.init(
      ourPgids: [], botPid: nil, bridgePid: nil, agents: nil, processes: [:], folderAgents: [FolderAgent(pid: 100, pgid: 100, cwd: dir)]))
    #expect(BlockedText.menuOffer(folder) == .stopIt)
    let known = TakeoverCheck.Blocker(resource: .strangeSession, holderPid: 100, sessionPid: 100, folder: "/home/alex/elsewhere")
    let earlier = TakeoverCheck.check(.init(ourPgids: [], botPid: nil, bridgePid: nil, agents: nil, processes: [:], known: [known]))
    #expect(BlockedText.menuOffer(earlier) == .startAnyway)
    #expect(BlockedText.menuOffer(folder + earlier) == .stopIt, "both: Stop it, and no Start anyway beside it")
    let sessionTelegram = TakeoverCheck.check(.init(
      ourPgids: [], botPid: .init(pid: 42, fileModifiedAt: 1000, holder: proc(42, ppid: 40, pgid: 40, ["bun", "server.ts"], cwd: "/x")),
      bridgePid: nil, agents: nil, processes: [40: proc(40, ["claude"], cwd: "/other")]))
    #expect(BlockedText.menuOffer(sessionTelegram) == nil, "neither: the card's Try again answers")
    #expect(BlockedText.menuOffer([]) == nil)
  }

  // MARK: a leftover Telegram connector

  @Test func aLeftoverTelegramConnectorIsNamedByItsOwnPidAndCanBeEnded() {
    let holder = proc(42, ppid: 1, pgid: 40, ["bun", "run", "--cwd", "/x", "server.ts"], cwd: "/x")
    let i = TakeoverCheck.Inputs(
      ourPgids: [], botPid: .init(pid: 42, fileModifiedAt: 1000, holder: holder), bridgePid: nil, agents: nil, processes: [:])
    let b = TakeoverCheck.check(i)
    #expect(b.count == 1 && b.first?.isLeftoverTelegram == true && b.first?.isStoppable == true)
    #expect(b.first?.message == "A leftover Telegram connector (pid 42, a bun program) is still running and holds your Telegram bot.")
    #expect(b.first?.message.contains("pid 40") == false, "the group's pid is not what the owner can find")
    #expect(BlockedText.offersStopIt(b))
    #expect(!BlockedText.offersStartAnyway(b), "two pollers on one bot stays refused")
  }

  @Test func aTelegramConnectorOfARunningSessionKeepsTheOldLine() {
    let holder = proc(42, ppid: 40, pgid: 40, ["bun", "server.ts"], cwd: "/x")
    let i = TakeoverCheck.Inputs(
      ourPgids: [], botPid: .init(pid: 42, fileModifiedAt: 1000, holder: holder), bridgePid: nil, agents: nil,
      processes: [40: proc(40, ["claude"], cwd: "/other")])
    let b = TakeoverCheck.check(i)
    #expect(b.first?.isStoppable == false)
    #expect(BlockedText.lines(b).first?.hasPrefix("Another Claude (pid 40, folder /other) is already using Telegram.") == true)
    #expect(!BlockedText.offersStopIt(b))
  }

  // MARK: Adopt copies the claude, not bun

  @Test func theGroupLeaderIsUsedWhenItIsTheClaude() {
    let leader = proc(40, ["/home/alex/.local/bin/claude", "--channels", "x"])
    let found = AdoptSession.claude(group: 40, snapshot: { $0 == 40 ? leader : nil }, groupPids: { _ in [40] })
    #expect(found == .claude(leader))
  }

  @Test func whenBunLeadsTheClaudeChildOfThatGroupIsUsed() {
    let bun = proc(40, ["bun", "--no-env-file", "run", "/c/apps/bridge/src/cli.ts", "start"])
    let claude = proc(41, ppid: 40, pgid: 40, ["/home/alex/.local/bin/claude", "--resume", "x"])
    let other = proc(42, ppid: 40, pgid: 40, ["/bin/sleep", "1"])
    let table: [Int32: ProcessSnapshot] = [40: bun, 41: claude, 42: other]
    let found = AdoptSession.claude(group: 40, snapshot: { table[$0] }, groupPids: { _ in [40, 42, 41] })
    #expect(found == .claude(claude))
    guard case .claude(let c) = found, let plan = AdoptPlan.from(snapshot: c, agentsEntry: nil, loginEnv: [:]) else {
      Issue.record("no plan")
      return
    }
    #expect(plan.claudePath == "/home/alex/.local/bin/claude", "never bun")
    #expect(AdoptPlan.stableClaude(NSHomeDirectory() + "/.local/share/claude/versions/2.1.328") == "auto", "the native install's file")
  }

  @Test func aGroupWithNoClaudeIsRefusedInPlainWords() {
    let bun = proc(40, ["bun", "run", "x.ts"])
    let found = AdoptSession.claude(group: 40, snapshot: { $0 == 40 ? bun : nil }, groupPids: { _ in [40] })
    #expect(found == .notClaude(program: "bun"))
    let holder = TakeoverCheck.Blocker(resource: .bridge, holderPid: 40, sessionPid: 40, folder: nil)
    let note = AdoptSession.note(found, holder: holder) ?? ""
    #expect(note.contains("running bun, not Claude") && note.contains("can\u{2019}t take it over"))
    #expect(MacWords.forbiddenWords(in: note).isEmpty)
  }

  @Test func aGroupWithNoLeaderLeftNamesTheLeftoverConnector() {
    let found = AdoptSession.claude(group: 40, snapshot: { _ in nil }, groupPids: { _ in nil })
    #expect(found == .unreadable)
    let tg = TakeoverCheck.Blocker(resource: .telegram, holderPid: 42, sessionPid: 40, folder: nil, holderCommand: "bun")
    let note = AdoptSession.note(found, holder: tg) ?? ""
    #expect(note.contains("pid 42") && note.contains("Stop it and continue"), Comment(rawValue: note))
    #expect(!note.contains("Couldn't read pid"))
  }

  // MARK: when the look could not be made

  @Test func aLookThatCouldNotBeMadeIsNeverNobodyThere() {
    let i = TakeoverCheck.Inputs(ourPgids: [], botPid: nil, bridgePid: nil, agents: nil, processes: [:], folderAgentsUnknown: true)
    let b = TakeoverCheck.check(i)
    #expect(b.map(\.resource) == [.folderUnknown])
    #expect(BlockedText.lines(b) == [BlockedText.folderUnknownLine])
    #expect(BlockedText.offersStartAnyway(b), "the owner's one-shot way on")
    #expect(!BlockedText.offersStopIt(b), "nothing is known, so nothing may be stopped")
    #expect(MacWords.forbiddenWords(in: BlockedText.folderUnknownLine).isEmpty)
  }

  @Test func aConnectorWithNoProgramNameIsStillOneSentence() {
    let b = TakeoverCheck.Blocker(resource: .telegram, holderPid: 9, sessionPid: 3, folder: nil)
    #expect(b.message == "A leftover Telegram connector (pid 9, a program) is still running and holds your Telegram bot.")
    let holder = proc(42, ppid: 1, pgid: 40, [], cwd: nil)
    let i = TakeoverCheck.Inputs(ourPgids: [], botPid: .init(pid: 42, fileModifiedAt: 1000, holder: ProcessSnapshot(pid: 42, ppid: 1, pgid: 40, startTime: 1, argv: ["server.ts"])), bridgePid: nil, agents: nil, processes: [:])
    _ = holder
    #expect(TakeoverCheck.check(i).first?.message.contains("a a") == false)
  }

  @Test func whatStopMaySignalIsOnTheCardItself() {
    let a = FolderAgent(pid: 100, pgid: 100, cwd: dir, stop: OtherTarget(pid: 100, pgid: 100, startTime: 5, mode: .group))
    let b = TakeoverCheck.check(.init(ourPgids: [], botPid: nil, bridgePid: nil, agents: nil, processes: [:], folderAgents: [a]))
    #expect(b.first?.stop == OtherTarget(pid: 100, pgid: 100, startTime: 5, mode: .group))
    let holder = ProcessSnapshot(pid: 42, ppid: 1, pgid: 40, startTime: 7, argv: ["bun", "server.ts"])
    let t = TakeoverCheck.check(.init(ourPgids: [], botPid: .init(pid: 42, fileModifiedAt: 1000, holder: holder), bridgePid: nil, agents: nil, processes: [:]))
    #expect(t.first?.stop == OtherTarget(pid: 42, pgid: 40, startTime: 7, mode: .pid), "a leftover connector is one process, never a group")
  }

  // MARK: a busy terminal server hides its panes

  @Test func aClaudeWhoseEnvironmentSaysItRunsOnTalosOwnSocketIsNeverListedWhateverTmuxAnswers() {
    let table = [proc(100, ["claude", "--name", "thread"], env: ["TMUX": "/private/tmp/tmux-501/talos,4242,0"])]
    #expect(FolderAgents.find(agentDir: dir, table: table, panes: [], ourPgids: [], selfPids: []).isEmpty, "no pane list at all, the variable alone")
    let elsewhere = [proc(100, ["claude", "--channels", "server:talos-app"], env: ["TMUX": "/private/tmp/tmux-501/default,4242,0"])]
    #expect(FolderAgents.find(agentDir: dir, table: elsewhere, panes: [], ourPgids: [], selfPids: []).map(\.pid) == [100])
    // the variable of an ancestor counts as well (a claude started by a shell inside the pane)
    let chain = [proc(50, ["bash"], env: ["TMUX": "/tmp/tmux-501/talos,1,0"]), proc(100, ppid: 50, ["claude"])]
    #expect(FolderAgents.find(agentDir: dir, table: chain, panes: [], ourPgids: [], selfPids: []).isEmpty)
  }

  // MARK: an SDK or Desktop session is not the owner's agent

  @Test func aProgramsClaudeIsNotInteractive() {
    func yes(_ s: ProcessSnapshot) -> Bool { FolderAgents.isInteractive(s) }
    #expect(yes(proc(1, ["claude"])))
    #expect(!yes(proc(1, ["claude"], tty: false)), "no controlling terminal")
    #expect(!yes(proc(1, ["claude", "--input-format", "stream-json", "--output-format", "stream-json"])))
    #expect(!yes(proc(1, ["claude", "--output-format=stream-json"])))
    #expect(!yes(proc(1, ["claude", "--input-format=stream-json"])))
    #expect(!yes(proc(1, ["claude", "--sdk-url", "wss://example.com/x"])))
    #expect(!yes(proc(1, ["claude", "--sdk-url=wss://example.com/x"])))
    #expect(!yes(proc(1, ["claude"], env: ["CLAUDE_CODE_ENTRYPOINT": "sdk-ts"])))
    #expect(!yes(proc(1, ["claude"], env: ["CLAUDE_CODE_ENTRYPOINT": "claude-desktop"])))
    #expect(yes(proc(1, ["claude"], env: ["CLAUDE_CODE_ENTRYPOINT": "cli"])))
    #expect(yes(proc(1, ["claude", "--output-format", "text"])), "only stream-json is a program's")
    #expect(FolderAgents.isInteractive(proc(1, ["claude"], tty: false), requireTerminal: false))
  }

  @Test func anSdkClaudeInTheFolderIsNeverListed() {
    let sdk = proc(100, ["claude", "--input-format", "stream-json", "--output-format", "stream-json"], tty: false)
    let desktop = proc(101, ["claude"], env: ["CLAUDE_CODE_ENTRYPOINT": "claude-desktop"])
    #expect(FolderAgents.find(agentDir: dir, table: [sdk, desktop], panes: [], ourPgids: [], selfPids: []).isEmpty)
  }

  // MARK: Stop only with a sign that it is an old kit's agent

  @Test func theOwnersPlainClaudeInTheFolderHasNoSignAndIsNotABlock() {
    let found = FolderAgents.find(agentDir: dir, table: [proc(100, ["claude"])], panes: [], ourPgids: [], selfPids: [])
    #expect(found.map(\.pid) == [100] && found.first?.oldKitSign == false)
    let b = TakeoverCheck.check(.init(ourPgids: [], botPid: nil, bridgePid: nil, agents: nil, processes: [:], folderAgents: found))
    #expect(b.isEmpty, "the start goes on")
    #expect(BlockedText.alsoOpenLine == "Claude is also open in this folder.")
  }

  @Test func eachOldKitSignIsOne() {
    // the launcher above it
    let bun = proc(40, ["bun", "--no-env-file", "run", "/home/alex/talos-src/apps/bridge/src/cli.ts", "start"])
    let under = FolderAgents.find(agentDir: dir, table: [bun, proc(41, ppid: 40, pgid: 40, ["claude"])], panes: [], ourPgids: [], selfPids: [])
    #expect(under.first?.oldKitSign == true)
    let recorded = proc(40, ["bun", "run", "/c/apps/bridge/src/cli.ts", "start"])
    #expect(FolderAgents.find(agentDir: dir, table: [recorded, proc(41, ppid: 40, pgid: 40, ["claude"])], panes: [], ourPgids: [], selfPids: [], kitRoots: ["/c"]).first?.oldKitSign == true)
    let script = proc(30, ["/bin/bash", dir + "/start-talos.sh"])
    #expect(FolderAgents.find(agentDir: dir, table: [script, proc(31, ppid: 30, pgid: 30, ["claude"])], panes: [], ourPgids: [], selfPids: []).first?.oldKitSign == true)
    // the old kit's channels
    for argv in [["claude", "--channels", "plugin:telegram@x"], ["claude", "--dangerously-load-development-channels", "server:talos-app"], ["claude", "--channels=server:talos-app"]] {
      #expect(FolderAgents.find(agentDir: dir, table: [proc(100, argv)], panes: [], ourPgids: [], selfPids: []).first?.oldKitSign == true, Comment(rawValue: argv.joined(separator: " ")))
    }
    // a pane of someone else's terminal server
    let pane = TmuxPane(socket: "/private/tmp/tmux-501/default", session: "kit", panePid: 50, cwd: dir)
    #expect(FolderAgents.find(agentDir: dir, table: [proc(50, ["zsh"]), proc(100, ppid: 50, ["claude"])], panes: [pane], ourPgids: [], selfPids: []).first?.oldKitSign == true)
  }

  @Test func theLauncherMatchIsTheOldKitsOwnFilesNotAnyBunWithACliTs() {
    let other = proc(40, ["bun", "run", "/home/alex/project/tools/cli.ts", "start"])
    #expect(FolderAgents.find(agentDir: dir, table: [other, proc(41, ppid: 40, pgid: 40, ["claude"])], panes: [], ourPgids: [], selfPids: []).first?.oldKitSign == false)
    let elsewhereBridge = proc(40, ["bun", "run", "/home/alex/other/apps/bridge/src/cli.ts", "start"])
    #expect(FolderAgents.find(agentDir: dir, table: [elsewhereBridge, proc(41, ppid: 40, pgid: 40, ["claude"])], panes: [], ourPgids: [], selfPids: [], kitRoots: ["/c"]).first?.oldKitSign == false, "a clone nobody recorded")
    let foreignScript = proc(30, ["/bin/bash", "/home/alex/elsewhere/start-talos.sh"])
    #expect(FolderAgents.find(agentDir: dir, table: [foreignScript, proc(31, ppid: 30, pgid: 30, ["claude"])], panes: [], ourPgids: [], selfPids: []).first?.oldKitSign == false, "another folder's script")
    #expect(!FolderAgents.isKnownLauncher(["bun", "run", "/c/apps/bridge/src/cli.ts"], agentDir: dir, kitRoots: ["/c"]), "no start argument")
  }

  @Test func theMenusStopListsEveryLineItWillStop() {
    let a = FolderAgent(pid: 100, pgid: 100, cwd: dir, tmuxSession: "kit", stop: OtherTarget(pid: 100, pgid: 100, startTime: 1, mode: .group))
    let b = FolderAgent(pid: 200, pgid: 200, cwd: dir, stop: OtherTarget(pid: 200, pgid: 200, startTime: 2, mode: .group))
    let blockers = TakeoverCheck.check(.init(ourPgids: [], botPid: nil, bridgePid: nil, agents: nil, processes: [:], folderAgents: [a, b]))
    #expect(BlockedText.lines(blockers).count == 2 && blockers.compactMap(\.stop).count == 2)
    #expect(BlockedText.lines(blockers)[0].contains("a background window named \u{201C}kit\u{201D}") && !BlockedText.lines(blockers)[0].contains("socket"))
  }

  // MARK: markers are part of the launch command

  @Test func theLaunchMarkersAreCommandsOfTheSameTmuxInvocationAsTheLaunch() {
    let c = TmuxCommands(tmux: "/usr/bin/tmux", socket: "talos", configPath: "/c.conf")
    let m = ["talos_launch": "abc", "talos_session": "sid"]
    for argv in [c.newSession(argv: ["claude"], cwd: "/x", markers: m), c.newWindow(argv: ["claude"], cwd: "/x", markers: m), c.respawnPane(argv: ["claude"], cwd: "/x", markers: m)] {
      let text = argv.joined(separator: " ")
      #expect(text.contains("; set-option -t =agent: @talos_launch abc ; set-option -t =agent: @talos_session sid"), Comment(rawValue: text))
    }
    #expect(!c.newSession(argv: ["claude"], cwd: "/x").contains("set-option"), "none given, none added")
  }
}

/// Adopt saves "automatic" only for Claude Code's own native install file, judged by where the path really is.
@Suite("Adopt: the native install's versions file")
struct NativeVersionsPathTests {
  private func tree() throws -> (root: String, home: String) {
    let root = try TestTemp.real(NSTemporaryDirectory()) + "/talos-bin-" + UUID().uuidString
    let home = root + "/real-home"
    for d in ["/.local/share/claude/versions", "/.local/share/claude/versions-evil", "/bin"] {
      try FileManager.default.createDirectory(atPath: home + d, withIntermediateDirectories: true)
    }
    for f in ["/.local/share/claude/versions/2.1.328", "/.local/share/claude/versions-evil/x", "/bin/claude"] {
      FileManager.default.createFile(atPath: home + f, contents: Data("#!/bin/sh\n".utf8), attributes: [.posixPermissions: 0o755])
    }
    return (root, home)
  }

  @Test func theNativeFileIsAutomaticAndEverythingElseStaysAsWritten() throws {
    let t = try tree()
    defer { try? FileManager.default.removeItem(atPath: t.root) }
    #expect(AdoptPlan.stableClaude(t.home + "/.local/share/claude/versions/2.1.328", home: t.home) == "auto")
    // not a plain prefix of the home: another file in the home, a sibling folder that only starts like the versions folder, the folder itself
    for kept in [t.home + "/bin/claude", t.home + "/.local/share/claude/versions-evil/x", t.home + "/.local/share/claude/versions/", t.home + "/.local/share/claude/versions"] {
      #expect(AdoptPlan.stableClaude(kept, home: t.home) == kept, "\(kept)")
    }
    #expect(AdoptPlan.stableClaude("/opt/tools/claude/versions/2.1", home: t.home) == "/opt/tools/claude/versions/2.1")
    #expect(AdoptPlan.stableClaude("claude", home: t.home) == "auto")
  }

  @Test func dotDotIsResolvedBeforeTheComparison() throws {
    let t = try tree()
    defer { try? FileManager.default.removeItem(atPath: t.root) }
    // looks like the versions folder, leaves it
    let out = t.home + "/.local/share/claude/versions/../../../../bin/claude"
    #expect(AdoptPlan.stableClaude(out, home: t.home) == out, "leaves the folder by ..")
    let sibling = t.home + "/.local/share/claude/versions/../versions-evil/x"
    #expect(AdoptPlan.stableClaude(sibling, home: t.home) == sibling)
    // does not look like it, arrives there
    #expect(AdoptPlan.stableClaude(t.home + "/bin/../.local/share/claude/versions/2.1.328", home: t.home) == "auto")
  }

  @Test func aHomeReachedThroughALinkIsTheSameHome() throws {
    let t = try tree()
    defer { try? FileManager.default.removeItem(atPath: t.root) }
    let link = t.root + "/link-home"
    try FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: t.home)
    #expect(AdoptPlan.stableClaude(t.home + "/.local/share/claude/versions/2.1.328", home: link) == "auto", "home given as the link")
    #expect(AdoptPlan.stableClaude(link + "/.local/share/claude/versions/2.1.328", home: t.home) == "auto", "path given through the link")
    #expect(AdoptPlan.stableClaude(link + "/bin/claude", home: link) == link + "/bin/claude")
  }
}
