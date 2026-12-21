import Foundation
import Testing
@testable import TalosDesktopCore
@testable import TalosSupervisor

/// `needs_you.resets_at` as the thread sessions' writer puts it in workers.json (`Runtime.persisted`): carried only under the usage-limit
/// kind, absent when it could not be worked out. The end-to-end checks are in WorkerUsageLimitTests and MainUsageLimitTests.
@Suite("workers.json: needs_you.resets_at")
struct UsageLimitResetsAtWriterTests {
  func runtime(prompt: String?, resetsAt: String?) -> WorkerManager.Runtime {
    var r = WorkerManager.Runtime(entry: .init(threadId: "trip", cwd: "/home/alex/proj"))
    r.entry.state = "live"
    r.needsYouPrompt = prompt
    r.needsYouAt = "2026-11-13T00:00:00.000Z"
    r.needsYouResetsAt = resetsAt
    return r
  }

  @Test func onlyTheUsageLimitCarriesIt() {
    let at = "2026-11-13T15:00:00.000Z"
    #expect(runtime(prompt: UsageLimitScreen.kind, resetsAt: at).persisted.needs_you?.resets_at == at)
    #expect(runtime(prompt: UsageLimitScreen.kind, resetsAt: nil).persisted.needs_you?.resets_at == nil, "unparsed: omitted")
    #expect(runtime(prompt: UsageLimitScreen.kind, resetsAt: nil).persisted.needs_you?.kind == "usage limit", "the needs-you itself stays")
    // a value left over from an earlier usage-limit screen never rides on another kind
    for kind in ["folder trust", "computer-use permissions", "a prompt"] {
      let e = runtime(prompt: kind, resetsAt: at).persisted
      #expect(e.needs_you?.kind == kind && e.needs_you?.resets_at == nil, "\(kind)")
    }
    // no pane, no needs-you, so no reset either
    var parked = runtime(prompt: UsageLimitScreen.kind, resetsAt: at)
    parked.entry.state = "parked"
    #expect(parked.persisted.needs_you == nil)
  }

  /// The end-to-end checks' helper agrees with the writer at every hour of the day: a screen read between 4pm and 5pm Paris time still
  /// means today's 4pm (`UsageLimitScreen.justPassed`), so the helper takes it; a 4pm older than that hour is still refused. Clocks pinned.
  @Test func theHelperTakesTheResetTheWriterMakesInTheHourAfterIt() {
    func reset(readAt s: String) -> String? {
      UsageLimitScreen.resetsAt("4pm (Europe/Paris)", after: Date(timeIntervalSince1970: ISOTime.parse(s)!), zone: TimeZone(identifier: "UTC")!)
        .map { ISOTime.string($0.timeIntervalSince1970) }
    }
    for read in ["2026-11-13T15:00:00Z", "2026-11-13T15:30:00Z", "2026-11-13T15:59:59Z", "2026-11-13T16:00:01Z", "2026-11-13T10:00:00Z"] {
      let d = Date(timeIntervalSince1970: ISOTime.parse(read)!)
      expectParisFourPm(reset(readAt: read), readAfter: d, readBy: d)
    }
    let late = Date(timeIntervalSince1970: ISOTime.parse("2026-11-13T16:00:01Z")!)
    withKnownIssue("today's 4pm, read more than an hour after it, is not the next one") {
      expectParisFourPm("2026-11-13T15:00:00.000Z", readAfter: late, readBy: late)
    }
  }
}

/// A `resets_at` as the synthetic screen's "4pm (Europe/Paris)" makes it: 16:00:00 in Paris, the next one after the screen was read
/// (after `readAfter`, or less than `UsageLimitScreen.justPassed` before it as the writer keeps a reset that has only just passed; at
/// most a day past `readBy`). A wrong zone, a wrong day or a missing value fails.
func expectParisFourPm(_ iso: String?, readAfter: Date, readBy: Date, sourceLocation: SourceLocation = #_sourceLocation) {
  guard let iso, let t = ISOTime.parse(iso) else {
    Issue.record("no resets_at: \(String(describing: iso))", sourceLocation: sourceLocation)
    return
  }
  var cal = Calendar(identifier: .gregorian)
  cal.timeZone = TimeZone(identifier: "Europe/Paris")!
  let c = cal.dateComponents([.hour, .minute, .second], from: Date(timeIntervalSince1970: t))
  #expect(c.hour == 16 && c.minute == 0 && c.second == 0, "\(iso) is not 4pm in Paris", sourceLocation: sourceLocation)
  #expect(
    t > readAfter.timeIntervalSince1970 - UsageLimitScreen.justPassed && t <= readBy.timeIntervalSince1970 + 86_400, "\(iso) is not the next 4pm",
    sourceLocation: sourceLocation)
}
