// What "Voice on this Mac" downloads, pinned: the uv release (an Astral build, signed and notarized, arm64), the two Kokoro model
// files and the hashed wheel set in voice-lock.txt. Every file is checked against its sha256 before it is used; a file that
// does not match is deleted. Apple Silicon and Intel Macs each have an entry. Checked 2026-12-01.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type VoiceFile = { name: string; url: string; sha256: string; size: number }
export type VoiceManifest = {
  /** Free disk the install needs at its peak, in MB (measured on a real install, with room to spare). */
  needMb: number
  python: string
  uv: { version: string; url: string; sha256: string; size: number }
  files: VoiceFile[]
  /** pip requirements with hashes, every wheel pinned. */
  lockFile: string
}

const MODEL_BASE = 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0'

const UV = 'https://github.com/astral-sh/uv/releases/download/0.13.12'
const FILES: VoiceFile[] = [
  {
    name: 'kokoro-v1.0.onnx',
    url: `${MODEL_BASE}/kokoro-v1.0.onnx`,
    sha256: '7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5',
    size: 325_532_387,
  },
  {
    name: 'voices-v1.0.bin',
    url: `${MODEL_BASE}/voices-v1.0.bin`,
    sha256: 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d',
    size: 28_214_398,
  },
]
const COMMON = {
  needMb: 1000, // measured: peak 744 MB on a real install (the cache goes once the wheels are in), 595 MB left
  python: '3.12',
  files: FILES,
}

/** One entry per Mac architecture (Bun's `process.arch`): Apple Silicon and Intel have their own uv build and wheel set. */
const MANIFESTS: Record<string, VoiceManifest> = {
  arm64: {
    ...COMMON,
    uv: {
      version: '0.13.12',
      url: `${UV}/uv-aarch64-apple-darwin.tar.gz`,
      sha256: 'd905e1a64548255c3ed1235fc933e5f7d0d5b7351d2b458c715d47577fe1412c',
      size: 14_648_604,
    },
    lockFile: join(dirname(fileURLToPath(import.meta.url)), 'voice-lock-arm64.txt'),
  },
  x64: {
    ...COMMON,
    uv: {
      version: '0.13.12',
      url: `${UV}/uv-x86_64-apple-darwin.tar.gz`,
      sha256: 'ed4e96c5b2c69dc1d3f0866ad5e3b659eeb6bd3e0f2dcf60b7c7d8fa39e77e72',
      size: 17_673_278,
    },
    lockFile: join(dirname(fileURLToPath(import.meta.url)), 'voice-lock-x64.txt'),
  },
}

/** The download for this architecture; undefined where there is none (the macOS voice still reads aloud). */
export const manifestFor = (arch: string): VoiceManifest | undefined => MANIFESTS[arch]
export const MANIFEST: VoiceManifest | undefined = manifestFor(process.arch)
