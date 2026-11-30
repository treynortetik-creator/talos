// Test double for TALOS_APP_TTS_CMD that writes a real (silent) WAV: argv is `file <out> <text>`; 8 kHz, 8-bit mono, 10 ms of
// sound per character, so a real ffmpeg can transcode and join the pieces and their lengths can be checked.
import { writeFileSync } from 'node:fs'

const [, , , out, text] = process.argv
const n = 80 * Array.from(text ?? '').length
const b = Buffer.alloc(44 + n, 128)
b.write('RIFF', 0)
b.writeUInt32LE(36 + n, 4)
b.write('WAVEfmt ', 8)
b.writeUInt32LE(16, 16)
b.writeUInt16LE(1, 20)
b.writeUInt16LE(1, 22)
b.writeUInt32LE(8000, 24)
b.writeUInt32LE(8000, 28)
b.writeUInt16LE(1, 32)
b.writeUInt16LE(8, 34)
b.write('data', 36)
b.writeUInt32LE(n, 40)
writeFileSync(out as string, b)
