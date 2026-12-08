import Foundation
import Testing

@testable import TalosDesktopCore

/// #303: with Main on the SDK, setup's checklist and start checks ask for nothing from a pane. The terminal runtime keeps its words.
@Suite("Checklist and start checks, by Main's runtime")
struct SdkChecklistTests {
  let home = "/home/alex"

  func row(_ id: String, _ i: FirstRun.Inputs) -> FirstRun.Row? { FirstRun.rows(i).first { $0.id == id } }

  // MARK: tmux row

  @Test func onTheSdkAMissingTmuxIsOptionalNotAFix() throws {
    let r = try #require(row("tmux", .init(home: home, mainOnSdk: true)))
    if case .fix = r.state { Issue.record("a missing tmux is not a failure on the SDK: \(r)") }
    #expect(r.title.contains("optional"), "the title says so: \(r.title)")
  }

  @Test func onTheSdkAnOldTmuxIsOptionalToo() throws {
    let r = try #require(row("tmux", .init(tmuxVersionOutput: "tmux 3.1c", home: home, mainOnSdk: true)))
    if case .fix = r.state { Issue.record("an old tmux is not a failure on the SDK: \(r)") }
  }

  @Test func onTheSdkATmuxThatIsThereStillReadsGreen() {
    #expect(row("tmux", .init(tmuxVersionOutput: "tmux 3.5a", home: home, mainOnSdk: true))?.state == .ok)
  }

  @Test func theTerminalRuntimeKeepsItsTmuxFix() throws {
    guard case .fix(let m)? = row("tmux", .init(home: home, mainOnSdk: false))?.state else { Issue.record("cli: a missing tmux stays a fix"); return }
    #expect(m.contains("stop when Talos quits"))
  }

  @Test func theWordsOfTheSdkRowsNameNoForbiddenWord() throws {
    let all = FirstRun.rows(.init(home: home, setupDone: true, mainOnSdk: true))
    for r in all where r.id == "tmux" || r.id == "trust" {
      let text: String
      switch r.state {
      case .ok: text = r.title
      case .fix(let m), .unknown(let m): text = r.title + " " + m
      }
      let bad = OnboardingCopy.forbiddenWords(in: text).filter { $0 != "tmux" }  // the checklist is Advanced: it may name tmux, never Terminal
      #expect(bad.isEmpty, "\(r.id): \(bad)")
    }
  }

  // MARK: first start row

  @Test func onTheSdkTheFirstStartRowIsDoneWhenMainIsUpWithNoDevChannelAnswer() throws {
    let up = try #require(row("trust", .init(agentDirTrusted: false, home: home, setupDone: true, mainOnSdk: true, sdkMainUp: true)))
    #expect(up.state == .ok, "\(up)")
  }

  @Test func onTheSdkTheFirstStartRowDoesNotAskForTheDevChannelWhileMainIsNotUp() throws {
    let r = try #require(row("trust", .init(agentDirTrusted: false, home: home, setupDone: true, mainOnSdk: true, sdkMainUp: false)))
    guard case .unknown(let m) = r.state else { Issue.record("waiting, not a fix: \(r)"); return }
    #expect(!m.lowercased().contains("dev-channel") && !m.contains("Start your agent"), "\(m)")
  }

  @Test func theTerminalRuntimeKeepsTheDevChannelWords() throws {
    guard case .fix(let m)? = row("trust", .init(agentDirTrusted: false, home: home, setupDone: true))?.state else { Issue.record("cli: still a fix"); return }
    #expect(m.contains("dev-channel"))
    #expect(row("trust", .init(agentDirTrusted: true, home: home, setupDone: true))?.state == .ok)
  }

  // MARK: the fix button

  @Test func onTheSdkNoTmuxFixIsOffered() {
    #expect(PrereqPlan.fix(for: "tmux", brew: "/opt/homebrew/bin/brew", onSdk: true) == nil)
    #expect(PrereqPlan.fix(for: "tmux", brew: nil, onSdk: true) == nil)
  }

  @Test func theTerminalRuntimeStillOffersTheTmuxFixAndTheOthersAreUntouched() {
    #expect(PrereqPlan.fix(for: "tmux", brew: "/opt/homebrew/bin/brew", onSdk: false) != nil)
    #expect(PrereqPlan.fix(for: "claude", brew: nil, onSdk: true) != nil, "claude is still needed on the SDK")
    #expect(PrereqPlan.fix(for: "bun", brew: nil, onSdk: true) != nil)
  }

  // MARK: start refusal

  @Test func onTheSdkAChangedTmuxIsNotARefusalToStart() {
    // tmux was installed after launch: the saved host now means tmux while this run uses the own terminal
    #expect(HostChoice.startBlock(saved: .auto, runningTmux: false, tmuxUsable: true, onSdk: true) == nil)
    #expect(HostChoice.startBlock(saved: .tmux, runningTmux: false, tmuxUsable: true, onSdk: true) == nil)
  }

  @Test func theTerminalRuntimeKeepsTheRefusal() {
    #expect(HostChoice.startBlock(saved: .tmux, runningTmux: false, tmuxUsable: true, onSdk: false) != nil)
    #expect(HostChoice.startBlock(saved: .tmux, runningTmux: false, tmuxUsable: true) != nil)
  }
}
