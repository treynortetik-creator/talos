// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { buildAudioTrace } from '../../src/features/problems/audioTrace.ts'

const IOS_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 TalosIOS/1.0+1'

describe('what the entry holds', () => {
  const env = {
    versions: { app: '1.0' },
    device: 'iphone_app' as const,
    routes: ['home', 'thread'],
    now: () => 1_700_000_000_000,
  }
  it('a hostile detail or MIME cannot carry content into the entry', () => {
    const p = buildAudioTrace(
      {
        code: 'play-rejected',
        detail: 'see https://evil.example/x?token=abc and my_notes.txt',
        mime: 'text/x; name=secret.txt',
      },
      env,
      IOS_UA,
      true,
    )
    expect(p.message).toContain('detail=other')
    expect(p.message).toContain('mime=other')
    expect(p.message).toContain('shell=native')
    expect(p.message).not.toContain('evil')
    expect(p.message).not.toContain('secret')
  })
})
