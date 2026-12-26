import Testing

@testable import TalosDesktopCore

/// One Settings on the Mac (LOCKED): which change happens, and what the page is told.
@Suite("One Settings: what may change")
struct MacSettingsGateTests {
  private var ready: MacSettingsGate.Facts {
    var f = MacSettingsGate.Facts()
    f.configured = true
    f.tmuxUsable = true
    f.runningTmux = true
    f.threads = .init(threads: [.init(id: "general", name: "Daily plan")], defaultThread: "general", readable: true)
    return f
  }

  @Test func theSevenRowsNeedAPressAndEveryRowTheWindowInFront() {
    for key in MacSettingKey.allCases {
      let value = MacSettingsGate.value(key, ready)
      func refusal(inFront: Bool, press: Bool) -> MacSettingReason? {
        MacSettingsGate.refusal(key, value, ready, windowIsKey: inFront, pressed: { press })
      }
      #expect(refusal(inFront: true, press: true) == nil, "\(key)")
      #expect(refusal(inFront: false, press: true) == .needsClick, "\(key)")
      #expect(refusal(inFront: true, press: false) == (key.needsPress ? .needsClick : nil), "\(key)")
    }
    #expect(MacSettingKey.allCases.filter(\.needsPress).count == 7)
  }

  @Test func aLockedRowStaysAsItIsAlsoWithAPressAndTheReasonIsTheLockTheRowShows() {
    var agent = ready, threads = ready, both = ready, sdk = ready, bare = ready, unset = ready
    agent.sessionUp = true
    threads.threadAgentsRun = true
    (both.sessionUp, both.threadAgentsRun) = (true, true)
    sdk.onSdk = true
    bare.tmuxUsable = false
    unset.configured = false
    let locked: [(MacSettingsGate.Facts, MacSettingKey, MacSettingReason)] = [
      (agent, .keepWorking, .lockedWhileRunning), (threads, .keepWorking, .lockedWhileThreadsRun),
      (both, .keepWorking, .lockedWhileAgentAndThreadsRun), (sdk, .keepWorking, .alwaysOn), (bare, .keepWorking, .notAvailable),
      (sdk, .unstickMain, .notAvailable), (sdk, .openTerminalOnDialog, .notAvailable), (unset, .sdkDefault, .notAvailable),
    ]
    for (f, key, why) in locked {
      #expect(MacSettingsGate.refusal(key, .on(false), f, windowIsKey: true, pressed: { true }) == why, "\(key) \(why)")
      #expect(MacSettingsGate.rows(f).first { $0.key == key }?.locked?.rawValue == why.rawValue)
    }
    func thread(_ id: String?) -> MacSettingReason? { MacSettingsGate.refusal(.notifyThread, .thread(id), ready, windowIsKey: true, pressed: { false }) }
    #expect(thread("gone") == .unknownThread && thread("general") == nil && thread(nil) == nil)
  }

  @Test func onlyAutomaticUpdatesThatWentOffAreTold() {
    let told = MacSettingKey.allCases.filter { NotificationPolicy.pageChanged($0, was: true, now: false) != nil }
    #expect(told == [.autoUpdate])
    #expect(NotificationPolicy.pageChanged(.autoUpdate, was: false, now: true) == nil && NotificationPolicy.pageChanged(.autoUpdate, was: false, now: false) == nil)
  }

  @Test func theListIsReadableWhateverIsInTheFileAndNobodyElsesPageIsAnswered() {
    var f = ready
    f.config.notifyThread = "../x"
    f.config.agentDir = "/home/alex/agent"
    #expect(NativeToWeb.validated(.macSettings(rev: 1, rows: MacSettingsGate.rows(f))) != nil)
    #expect(!"\(MacSettingsGate.rows(f).map(\.object))".contains("/"), "no path of this Mac is in it")
    func answers(_ ready: Bool, _ signedIn: Bool, _ barred: Bool, _ features: [String]) -> Bool {
      MacSettingsGate.answers(pageReady: ready, signedIn: signedIn, barred: barred, pageFeatures: features)
    }
    let on = ["mac-settings/1"]
    #expect(answers(true, true, false, on))
    #expect(!answers(false, true, false, on) && !answers(true, false, false, on) && !answers(true, true, true, on) && !answers(true, true, false, []))
  }
}
