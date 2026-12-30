// jsdom has no IntersectionObserver, and the permission card's Allow stays off until one reports the call box and the Allow button
// fully visible (it fails closed). `installAlwaysVisible()` is for the tests that are not about that gate: every target reports
// "fully visible". It is installed per test file (never globally: other screens read the observer's absence).
export function installAlwaysVisible() {
  const g = globalThis as unknown as { IntersectionObserver: unknown }
  const original = g.IntersectionObserver
  class AlwaysVisible {
    constructor(private cb: IntersectionObserverCallback) {}
    observe(target: Element) {
      queueMicrotask(() =>
        this.cb(
          [{ target, isIntersecting: true, intersectionRatio: 1 } as unknown as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        ),
      )
    }
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
  g.IntersectionObserver = AlwaysVisible
  return () => {
    g.IntersectionObserver = original
  }
}
