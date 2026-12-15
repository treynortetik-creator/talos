import Testing
import TalosTestSupport

/// How far the rig stretches its waits: 3 times the machine's time factor, unless the wait scale is set outright.
@Suite("The rig's wait scale")
struct WaitScaleTests {
  @Test func theTimeFactorStretchesTheWaitsAndThreeIsTheFloor() {
    #expect(readWaitScale([:]) == 3)
    #expect(readWaitScale(["TALOS_TEST_TIME_FACTOR": "1"]) == 3)
    #expect(readWaitScale(["TALOS_TEST_TIME_FACTOR": "2"]) == 6)
    #expect(readWaitScale(["TALOS_TEST_TIME_FACTOR": "1.5"]) == 4.5)
    for bad in ["", "fast", "0", "0.5", "-2", "nan"] {
      #expect(readWaitScale(["TALOS_TEST_TIME_FACTOR": bad]) == 3, "factor \(bad)")
    }
  }

  @Test func aWaitScaleSetOutrightWinsOverTheTimeFactor() {
    #expect(readWaitScale(["TALOS_TEST_WAIT_SCALE": "1", "TALOS_TEST_TIME_FACTOR": "3"]) == 1)
    #expect(readWaitScale(["TALOS_TEST_WAIT_SCALE": "0", "TALOS_TEST_TIME_FACTOR": "2"]) == 6, "a scale of 0 is not set")
  }
}
