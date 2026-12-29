import Foundation
import Testing
@testable import TalosDesktopCore

final class StubService: LoginItemService {
  var status: LoginItemPlan.Service
  var afterRegister: LoginItemPlan.Service
  init(status: LoginItemPlan.Service = .notRegistered, afterRegister: LoginItemPlan.Service) {
    self.status = status
    self.afterRegister = afterRegister
  }
  func register() throws {
    status = afterRegister
  }
  func unregister() throws {
    status = .notRegistered
  }
}

final class StubFiles: LaunchAgentFiles {
  var files: [String: Data] = [:]
  func exists(_ path: String) -> Bool { files[path] != nil }
  func write(_ data: Data, to path: String) throws { files[path] = data }
  func remove(_ path: String) throws { files[path] = nil }
}

@Suite("LoginItemManager")
struct LoginItemManagerTests {
  func make(_ svc: StubService, _ files: StubFiles) -> LoginItemManager {
    LoginItemManager(service: svc, files: files, home: "/home/alex", bundleId: "app.talos.desktop", executable: "/home/alex/Applications/Talos.app/Contents/MacOS/Talos")
  }
  let path = "/home/alex/Library/LaunchAgents/app.talos.desktop.plist"

  @Test func notFoundFallsBackToALaunchAgentWithRunAtLoadAndNoKeepAlive() throws {
    let s = StubService(afterRegister: .notFound), f = StubFiles()
    let m = make(s, f)
    #expect(m.turnOn() == .fellBackToLaunchAgent)
    let data = try #require(f.files[path])
    let obj = try PropertyListSerialization.propertyList(from: data, format: nil)
    let o = try #require(obj as? [String: Any])
    #expect(o["RunAtLoad"] as? Bool == true && o["KeepAlive"] == nil)
    #expect(o["Label"] as? String == "app.talos.desktop" && (o["ProgramArguments"] as? [String]) == ["/home/alex/Applications/Talos.app/Contents/MacOS/Talos"])
    #expect(m.isOn)
  }

  @Test func turningOffRemovesWhicheverWasUsed() {
    let s1 = StubService(afterRegister: .enabled), f1 = StubFiles()
    let m1 = make(s1, f1)
    _ = m1.turnOn()
    #expect(m1.turnOff() == nil)
    #expect(s1.status == .notRegistered && !m1.isOn)

    let s2 = StubService(afterRegister: .notFound), f2 = StubFiles()
    let m2 = make(s2, f2)
    _ = m2.turnOn()
    #expect(m2.turnOff() == nil)
    #expect(f2.files.isEmpty && !m2.isOn)
  }
}
