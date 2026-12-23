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

  // MARK: first start row

  @Test func onTheSdkTheFirstStartRowIsDoneWhenMainIsUpWithNoDevChannelAnswer() throws {
    let up = try #require(row("trust", .init(agentDirTrusted: false, home: home, setupDone: true, mainOnSdk: true, sdkMainUp: true)))
    #expect(up.state == .ok, "\(up)")
  }

  // MARK: the fix button

  // MARK: start refusal

  @Test func onTheSdkAChangedTmuxIsNotARefusalToStart() {
    // tmux was installed after launch: the saved host now means tmux while this run uses the own terminal
    #expect(HostChoice.startBlock(saved: .auto, runningTmux: false, tmuxUsable: true, onSdk: true) == nil)
    #expect(HostChoice.startBlock(saved: .tmux, runningTmux: false, tmuxUsable: true, onSdk: true) == nil)
  }

}
