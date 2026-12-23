// The built-in macOS voice as the last step of read aloud: `say` writes a WAV directly (24 kHz, 16-bit, mono), so it joins with
// the other engines' pieces and needs no ffmpeg. The text goes in through a file (never as an argument: no flag injection).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runArgv } from '../exec.ts'

export const SAY_BIN = '/usr/bin/say'

export async function sayToWav(
  text: string,
  out: string,
  timeoutMs = 60_000,
  bin = SAY_BIN,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'talos-say-'))
  try {
    const file = join(dir, 'text.txt')
    writeFileSync(file, text)
    const r = await runArgv(
      [bin, '--file-format=WAVE', '--data-format=LEI16@24000', '-o', out, '-f', file],
      timeoutMs,
      undefined,
      Boolean(signal),
      signal,
    )
    return r.ok
      ? { ok: true }
      : { ok: false, reason: r.reason === 'timeout' ? 'timed out' : `say failed (${r.reason})` }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
