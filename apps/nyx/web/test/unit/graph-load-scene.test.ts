// Whether a graph can be drawn here is asked before anything of the scene is downloaded: no WebGL, nothing fetched.
import { describe, expect, it } from 'vitest';
import { webglAvailable } from '#lib/graph/load.ts';

/** A document whose canvas gives these contexts (null for none, a function to throw). */
const doc = (contexts: Record<string, unknown>) => {
  const asked: string[] = [];
  return { asked, createElement: () => ({ getContext: (k: string) => { asked.push(k); const v = contexts[k]; if (typeof v === 'function') return (v as () => unknown)(); return v ?? null; } }) };
};

describe('can this browser draw the graph', () => {
  it('is yes when a context can be made, and hands it back at once so it does not use up one of the browser\'s few', () => {
    let lost = 0;
    const d = doc({ webgl2: { getExtension: (n: string) => (n === 'WEBGL_lose_context' ? { loseContext: () => void (lost += 1) } : null) } });
    expect(webglAvailable(d)).toBe(true);
    expect(d.asked).toEqual(['webgl2']);
    expect(lost).toBe(1);
  });
  it('tries the older kind of context when the newer is not there', () => {
    const d = doc({ webgl: {} });
    expect(webglAvailable(d)).toBe(true);
    expect(d.asked).toEqual(['webgl2', 'webgl']);
  });
  it('is no when neither can be made', () => {
    expect(webglAvailable(doc({}))).toBe(false);
  });
  it('is no when asking throws (some browsers throw for a blocked context)', () => {
    expect(webglAvailable(doc({ webgl2: () => { throw new Error('blocked'); } }))).toBe(false);
  });
  it('is yes for a context with no way to hand it back', () => {
    expect(webglAvailable(doc({ webgl2: { getExtension: () => null } }))).toBe(true);
    expect(webglAvailable(doc({ webgl2: {} }))).toBe(true);
  });
});
