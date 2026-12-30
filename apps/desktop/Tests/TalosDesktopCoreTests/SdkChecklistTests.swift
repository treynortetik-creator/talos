import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Checklist and start checks, by Main's runtime")
struct SdkChecklistTests {
  @Test func onTheSdkAChangedTmuxIsNotARefusalToStart() {
    // tmux was installed after launch: the saved host now means tmux while this run uses the own terminal
    #expect(HostChoice.startBlock(saved: .auto, runningTmux: false, tmuxUsable: true, onSdk: true) == nil)
    #expect(HostChoice.startBlock(saved: .tmux, runningTmux: false, tmuxUsable: true, onSdk: true) == nil)
  }
}
