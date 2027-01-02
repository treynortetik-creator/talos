// Files in and out (spec 4.4, 3.5). Downloads are verified against the signed sha256 before they touch disk under a
// name we choose; uploads go to PUT /bridge/media/:id with X-Talos-Sha256. Paths the agent may not upload are refused.
import { createHash } from 'node:crypto'
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, sep } from 'node:path'
import { type AttachmentRefT, type MessageAttachmentT, newId } from '@talos-app/protocol'
import type { BridgePaths } from './config.ts'
import { runArgv } from './exec.ts'
import { ensureDir, removeFile, writeFileAtomic } from './fsutil.ts'
import { foldName } from './guards/os-sandbox-folder.ts'
import { withoutCameraData } from './jpeg-metadata.ts'
import { leadAttachRefusal } from './lead/marker-roots.ts'
import type { Logger } from './log.ts'
import { withFilesBeside } from './page-files.ts'
import { realFileOrNull } from './real-file.ts'
import type { RelayHttp } from './relay-http.ts'
import { isSameOneNameFile, openResolvedNoFollow, readRegularFile } from './safe-open.ts'
import { AUDIO_MIME, UPLOAD_COPY_PREFIX } from './tts.ts'

/** SHA-256 of a whole file, in lowercase hex. The protocol's `sha256Hex` runs in browsers too and takes about 30 times as long. */
const fileSha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

export const MAX_FILE_BYTES = 50 * 1024 * 1024
/** `p` is `root` or inside it. On a Mac both sides are folded (case and Unicode form, `foldName`) as its disk compares them, so
 * a differently spelled path to the same folder is inside it; on other systems they are compared as they are. */
const inside = (p: string, root: string, platform: NodeJS.Platform) => {
  const f = foldName(p, platform)
  const r = foldName(root, platform)
  return f === r || f.startsWith(r + sep)
}
/** Old files going back up at once (each is read whole into memory). */
const MAX_CONCURRENT_REHYDRATES = 2

const MIME_BY_EXT: Record<string, string> = {
  ...Object.fromEntries(Object.entries(AUDIO_MIME).map(([k, v]) => [`.${k}`, v])),
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.vtt': 'text/vtt',
  '.srt': 'application/x-subrip',
  '.html': 'text/html',
  '.htm': 'text/html',
}
const EXT_BY_MIME: Record<string, string> = {
  'audio/mp4': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'text/vtt': '.vtt',
  'application/x-subrip': '.srt',
  'application/json': '.json',
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const UNSAFE_NAME_CHARS = /[:/\\\u0000-\u001f\u007f-\u009f]/g

/**
 * The stored file name for an upload. A display title the agent gives is cleaned of characters unsafe in file names
 * (: / \ and control characters) and always ends in the real file's extension, so a download keeps opening as what it is.
 * Without a usable title the file's own name is kept.
 */
export function storedFileName(title: string | undefined, realPath: string, mime: string): string {
  const cleaned = (title ?? '').replace(UNSAFE_NAME_CHARS, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').trim()
  if (!cleaned) return ownFileName(realPath)
  const pathExt = extname(realPath).toLowerCase()
  const ext = /^\.[a-z0-9]{1,8}$/.test(pathExt) ? pathExt : (EXT_BY_MIME[mime] ?? '')
  if (!ext) return clipUnits(cleaned, 200)
  if (cleaned.toLowerCase().endsWith(ext)) return ownFileName(cleaned)
  // cut the title, not the extension
  return clipUnits(cleaned, 200 - ext.length).trimEnd() + ext
}

/** The file's own name, at most 200 UTF-16 units: a long one loses the end of its stem, never its extension. */
export function ownFileName(realPath: string): string {
  const own = basename(realPath)
  if (own.length <= 200) return own
  const ext = extname(own)
  if (!/^\.[A-Za-z0-9]{1,8}$/.test(ext)) return clipUnits(own, 200)
  return clipUnits(own.slice(0, -ext.length), 200 - ext.length).trimEnd() + ext
}

/** At most `max` UTF-16 units, cut at a whole character (half an emoji cannot be encoded for the upload). */
function clipUnits(s: string, max: number): string {
  if (s.length <= max) return s
  const code = s.charCodeAt(max - 1)
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max)
}

export const mimeFor = (path: string) => MIME_BY_EXT[extname(path).toLowerCase()] ?? 'application/octet-stream'

export function kindFor(mime: string): AttachmentRefT['kind'] {
  if (mime === 'text/html') return 'html'
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/')) return 'audio'
  if (mime.startsWith('video/')) return 'video'
  return 'file'
}

export class MediaError extends Error {}

/** $HOME first (a test or a service can point it elsewhere at run time), the account's home otherwise. */
const userHome = () => process.env.HOME || homedir()

/** `path` is the file to hand to the agent and `mime` its type; `ref` is what the owner's device signed. */
export type Downloaded = { path: string; mime: string; ref: AttachmentRefT }

const HEIC_CONVERT_MS = 20_000

/**
 * Whose path is being judged: a thread's own session (`worker`) has the tighter rules `checkUploadable` applies. `closed` is the
 * folders closed to this project (supervisor/project-start.ts).
 */
export type Sender = { worker?: boolean; leadCwd?: string; leadParentCwd?: string; thread?: string; closed?: string[] }

export type UploadOptions = {
  role?: 'attachment' | 'voice_reply'
  name?: string
  mime?: string
  kind?: AttachmentRefT['kind']
  thumbnail?: boolean
}

export class MediaStore {
  constructor(
    private readonly p: BridgePaths,
    private readonly http: RelayHttp,
    private readonly log?: Logger,
    /** Writes the kept copy; injectable so a full disk can be tested. */
    private readonly writeCopy: (path: string, bytes: Uint8Array, mode: number) => void = writeFileAtomic,
  ) {
    ensureDir(p.media)
  }

  /**
   * Where a downloaded payload lives (by id, so a name chosen by the sender never reaches the file system). The sidecar is
   * `<id>.json`, so a payload whose extension is `.json` is stored as `<id>.data.json`: the two can never share a path.
   * No lookup falls back from `<id>.data.json` to `<id>.json`: that one is the sidecar.
   */
  private localPath(mediaId: string, ext: string) {
    return join(this.p.media, `${mediaId}${ext === '.json' ? '.data.json' : ext}`)
  }

  /** The bytes of an owner attachment, checked for size and sha256 against the signed AttachmentRef; nothing is written. */
  async fetchVerified(ref: AttachmentRefT): Promise<Uint8Array> {
    const bytes = await this.http.getMedia(ref.media_id, Math.min(ref.size, MAX_FILE_BYTES))
    if (bytes.length !== ref.size) throw new MediaError(`size mismatch for ${ref.media_id}`)
    if (fileSha256(bytes) !== ref.sha256) throw new MediaError(`sha256 mismatch for ${ref.media_id}`)
    return bytes
  }

  /** Downloads an owner attachment and checks size and sha256 against the signed AttachmentRef. */
  async download(ref: AttachmentRefT): Promise<Downloaded> {
    const bytes = await this.fetchVerified(ref)
    const nameExt = extname(ref.name).toLowerCase()
    const ext = EXT_BY_MIME[ref.mime] ?? (/^\.[a-z0-9]{1,5}$/.test(nameExt) ? nameExt : '')
    const path = this.localPath(ref.media_id, ext)
    writeFileAtomic(path, bytes, 0o600)
    writeFileAtomic(join(this.p.media, `${ref.media_id}.json`), JSON.stringify({ path, ref }), 0o600)
    const jpeg = /\.hei[cf]$/.test(path) ? await this.heicToJpeg(path, ref.media_id) : null
    return jpeg ? { path: jpeg, mime: 'image/jpeg', ref } : { path, mime: ref.mime, ref }
  }

  /**
   * A JPEG copy of an iPhone photo, made with macOS's own `sips`: Chrome and Firefox cannot convert one before the upload,
   * and the agent cannot open it. The original stays, for `media.fetch`. Null when it cannot be made: the original is used.
   */
  private async heicToJpeg(path: string, mediaId: string): Promise<string | null> {
    const out = this.localPath(mediaId, '.jpg')
    const r = await runArgv(['/usr/bin/sips', '-s', 'format', 'jpeg', path, '--out', out], HEIC_CONVERT_MS)
    try {
      // sips can end well without a picture, and it keeps the place where the photo was taken
      const made = r.ok ? readRegularFile(out, MAX_FILE_BYTES) : null
      const jpeg = made && withoutCameraData(made)
      if (jpeg) {
        writeFileAtomic(out, jpeg, 0o600)
        return out
      }
      removeFile(out)
    } catch {
      // the original is used
    }
    this.log?.warn('HEIC photo not converted', { media_id: mediaId, reason: r.ok ? 'no picture' : r.reason })
    return null
  }

  /** True when `st` (a stat of a name or of an open handle) is one of the key files: the same device and inode. */
  private isKeyFile(st: { dev: number; ino: number }): boolean {
    const candidates = (() => {
      try {
        return readdirSync(this.p.bridgeKeyJoinDir).map((n) => join(this.p.bridgeKeyJoinDir, n))
      } catch {
        return [] // no such folder
      }
    })()
    for (const k of [
      ...candidates,
      this.p.bridgeKey,
      this.p.bridgeKeyNext,
      this.p.bridgeKeyPrev,
      this.p.bridgeKeyReplaced,
      this.p.bridgeKeyUndone,
      this.p.modKey,
    ]) {
      try {
        const ks = statSync(k)
        if (ks.dev === st.dev && ks.ino === st.ino) return true
      } catch {
        // no such key file
      }
    }
    return false
  }

  /** Paths that must not leave the Mac through `reply`/`attach` (keys, ledger, config, tokens). This guards the NAME, to
   * stop accidents, and the key files also by their identity (a hard link to one is refused); a plain COPY of the bytes under
   * another name is not caught (see docs/SECURITY.md). */
  isSensitive(realPath: string, platform: NodeJS.Platform = process.platform): boolean {
    const home = existsSync(this.p.home) ? realpathSync(this.p.home) : this.p.home
    // On a Mac the home is found however its name is spelled; the media and approved folders stay exact, so folding can only
    // refuse more (a media file spelled in another case is refused, never let through).
    const inHome = inside(realPath, home, platform)
    const inMedia = realPath.startsWith(join(home, 'media') + sep) || realPath.startsWith(join(home, 'approved') + sep)
    if (inHome && !inMedia) return true
    // the machine's own files: /proc/self/environ would carry the bridge's environment, and a file there has no honest size
    if (/^\/(proc|sys|dev)(\/|$)/.test(foldName(realPath, platform))) return true
    // the key files by IDENTITY, not name: a hard link to one under another name (or a bind of it) is the same file (R0754)
    try {
      if (this.isKeyFile(statSync(realPath))) return true
    } catch {
      // not readable: the upload will say so
    }
    // Fixed token files, kept off the wire after the Telegram mirror went: compared by real path, so a symlink is caught.
    for (const f of [
      join(userHome(), '.claude', 'channels', 'telegram', '.env'),
      join(userHome(), '.config', 'talos', 'notify.env'),
    ]) {
      try {
        if (existsSync(f) && foldName(realpathSync(f), platform) === foldName(realPath, platform)) return true
      } catch {
        // an unreadable link is not this file
      }
    }
    const b = foldName(basename(realPath), platform)
    return b === '.env' || b.startsWith('.env.') || b === 'bridge.env'
  }

  /**
   * Validates a path the agent gave us. A thread session (`worker`) may send a file from its OWN thread's inbox (`thread` is
   * its id), never another thread's, and nothing from the Talos home or a lead's protected roots.
   */
  checkUploadable(
    path: string,
    opts: Sender & {
      /** Which system's disk rules to judge by (a test sets it); the running system's by default. */
      platform?: NodeJS.Platform
    } = {},
  ): { realPath: string; size: number; dev: number; ino: number } {
    const platform = opts.platform ?? process.platform
    if (!isAbsolute(path)) throw new MediaError(`not an absolute path: ${path}`)
    if (!existsSync(path)) throw new MediaError(`no such file: ${path}`)
    const realPath = realpathSync(path)
    const st = statSync(realPath)
    if (!st.isFile()) throw new MediaError(`not a regular file: ${path}`)
    if (st.size > MAX_FILE_BYTES) throw new MediaError(`file is over 50 MB: ${path}`)
    // the threads' inboxes (outside the Talos home): a thread session sends its own and no other
    if (opts.worker && this.p.inbox) {
      const root = existsSync(this.p.inbox) ? realpathSync(this.p.inbox) : this.p.inbox
      // found by folded name, but the thread's own files are allowed by the exact one: another spelling of the inbox is refused
      if (inside(realPath, root, platform) && foldName(realPath, platform) !== foldName(root, platform)) {
        if (opts.thread && realPath.startsWith(join(root, opts.thread) + sep))
          return { realPath, size: st.size, dev: st.dev, ino: st.ino }
        throw new MediaError(`a thread session can only send files from its own inbox: ${basename(path)}`)
      }
    }
    if (this.isSensitive(realPath, platform))
      throw new MediaError(`refusing to upload a protected file: ${basename(path)}`)
    // media/ holds every thread's files in one flat folder: a thread's own session sends its own files, never one from here
    if (opts.worker) {
      const home = existsSync(this.p.home) ? realpathSync(this.p.home) : this.p.home
      if (inside(realPath, home, platform))
        throw new MediaError(`a thread session cannot send a file from the Talos folder: ${basename(path)}`)
      // a lead: nothing inside the protected roots its marker lists
      const why = leadAttachRefusal(opts.leadCwd, realPath, opts.leadParentCwd)
      if (why) throw new MediaError(`${why}: ${basename(path)}`)
      if (opts.closed?.some((c) => inside(realPath, realFileOrNull(c) ?? c, platform)))
        throw new MediaError(`this file is closed to this project, so the project can't send it: ${basename(path)}`)
    }
    return { realPath, size: st.size, dev: st.dev, ino: st.ino }
  }

  /** The bytes of a path the agent gave, under the same rules as an upload: for a tool that sends them some other way. */
  readUploadable(path: string, sender?: Sender): Uint8Array {
    return this.readChecked(path, this.checkUploadable(path, sender), sender)
  }

  /** The bytes of a path `checkUploadable` accepted, judged again on the handle they are read from. */
  private readChecked(
    path: string,
    { realPath, dev, ino }: { realPath: string; dev: number; ino: number },
    sender?: Sender,
  ): Uint8Array {
    // Read through ONE handle opened with no link followed, not by name: a folder swapped for a link to the bridge home
    // after the check above would otherwise send a protected file (keys, ledger) off the Mac. The handle is fstat'ed
    // again because the check above was on a name. O_NONBLOCK: a named pipe must not hang the bridge.
    // The look by name right before the open is for the one-name rule: a hard link to an outside file, taken away after
    // the open, leaves one name on the handle (safe-open.ts isSameOneNameFile).
    let fd: number
    let look: BigIntStats
    try {
      look = lstatSync(realPath, { bigint: true })
      fd = openResolvedNoFollow(realPath, constants.O_NONBLOCK)
    } catch {
      throw new MediaError(`cannot read ${basename(path)}`)
    }
    try {
      const st = fstatSync(fd)
      if (!st.isFile()) throw new MediaError(`not a regular file: ${path}`)
      if (st.size > MAX_FILE_BYTES) throw new MediaError(`file is over 50 MB: ${path}`)
      // the HANDLE is what is read, so the handle is what is judged: not a key file whatever its name, and for a thread session
      // the very file that was checked, with one name (a swap or a hard link made after the check on the name must not win)
      if (this.isKeyFile(st)) throw new MediaError(`refusing to upload a protected file: ${basename(path)}`)
      if (sender?.worker) {
        if (st.dev !== dev || st.ino !== ino)
          throw new MediaError(`the file changed while it was being read: ${basename(path)}`)
        if (st.nlink > 1 || look.nlink > 1n)
          throw new MediaError(`refusing to upload a file with more than one name: ${basename(path)}`)
        if (!isSameOneNameFile(look, fstatSync(fd, { bigint: true })))
          throw new MediaError(`the file changed while it was being read: ${basename(path)}`)
      }
      return readFileSync(fd)
    } catch (e) {
      if (e instanceof MediaError) throw e
      throw new MediaError(`cannot read ${basename(path)}`)
    } finally {
      closeSync(fd)
    }
  }

  /** A page with the files it names from its own folder written into it (page-files.ts). Each is judged and read as if it were sent itself. */
  private withPageFiles(page: string, bytes: Uint8Array, sender?: Sender): Uint8Array {
    const dir = dirname(page)
    // Talos's own folder holds the files of every thread side by side: nothing is taken from there
    if (inside(dir, realFileOrNull(this.p.home) ?? this.p.home, process.platform)) return bytes
    return withFilesBeside(bytes, MAX_FILE_BYTES, (path, room) => {
      try {
        const checked = this.checkUploadable(join(dir, path), sender)
        // the file itself, not only its name, is in the page's folder and of the same kind: a link out of it is left alone
        if (checked.size > room || checked.realPath !== join(dir, path)) return null
        return { bytes: this.readChecked(join(dir, path), checked, sender), mime: mimeFor(checked.realPath) }
      } catch {
        return null
      }
    })
  }

  /**
   * Set in a key-less command-line process (R0754): the file goes to the live bridge, which reads it, uploads it and answers the ref.
   * This process still judges the path first; the bridge judges it again by the same rules.
   */
  remote?: (path: string, o: UploadOptions) => Promise<MessageAttachmentT>

  /** Uploads a local file and returns its AttachmentRef. */
  async upload(
    path: string,
    opts: UploadOptions & {
      /** Who is sending (what `checkUploadable` takes). The path is resolved and judged again here, by these same rules, and
       * the file is read from that resolution: a name re-pointed since the caller's own check gets no weaker a look. */
      sender?: Sender
    } = {},
  ): Promise<MessageAttachmentT> {
    const { realPath, dev, ino } = this.checkUploadable(path, opts.sender)
    if (this.remote) {
      const o: UploadOptions = {
        ...(opts.role ? { role: opts.role } : {}),
        ...(opts.name !== undefined ? { name: opts.name } : {}),
        ...(opts.mime ? { mime: opts.mime } : {}),
        ...(opts.kind ? { kind: opts.kind } : {}),
      }
      if (!opts.thumbnail) return this.remote(path, o)
      try {
        return await this.remote(path, { ...o, thumbnail: true })
      } catch (e) {
        // a live bridge from before the previews refuses the unknown word before it reads the file: ask as before
        if (!/unrecognized key.*thumbnail/i.test((e as Error).message)) throw e
        return this.remote(path, o)
      }
    }
    const own = this.readChecked(path, { realPath, dev, ino }, opts.sender)
    const mime = opts.mime ?? mimeFor(realPath)
    const bytes = mime === 'text/html' ? this.withPageFiles(realPath, own, opts.sender) : own
    const sha = fileSha256(bytes)
    const id = newId('md')
    const name = opts.name === undefined ? ownFileName(realPath) : storedFileName(opts.name, realPath, mime)
    // beside the file itself, so the message hardly waits for it; it never throws
    const small = opts.thumbnail ? this.thumbnail(bytes, mime) : undefined
    await this.http.putMedia(id, bytes, sha, mime, name)
    const ref: AttachmentRefT = {
      media_id: id,
      kind: opts.kind ?? kindFor(mime),
      role: opts.role ?? 'attachment',
      mime,
      name,
      size: bytes.length,
      sha256: sha,
    }
    // Keep our own copy: the agent's path is often a temp file that is gone long before the relay's 7-day buffer ends,
    // and `media.fetch` can only bring back what is still on the Mac. A file already in the media folder is its own copy.
    const mediaDir = existsSync(this.p.media) ? realpathSync(this.p.media) : this.p.media
    let keepPath = realPath
    if (!realPath.startsWith(mediaDir + sep)) {
      const ext = extname(name).toLowerCase()
      const copyPath = join(this.p.media, `${UPLOAD_COPY_PREFIX}${id}${/^\.[a-z0-9]{1,5}$/.test(ext) ? ext : ''}`)
      try {
        this.writeCopy(copyPath, bytes, 0o600)
        keepPath = copyPath
      } catch (e) {
        // Best effort: the relay already has the bytes, so a full disk must not make a delivered file look like a failed
        // send (the agent would send it again). The sidecar keeps pointing at the original path.
        this.log?.warn('kept copy not written', { media_id: id, error: (e as Error).message })
      }
    }
    // the sidecar index lets `media.fetch` re-upload it after the relay's buffer expires
    writeFileAtomic(join(this.p.media, `${id}.json`), JSON.stringify({ path: keepPath, ref }), 0o600)
    const thumbnail_id = await small
    return thumbnail_id ? { ...ref, thumbnail_id } : ref
  }

  /**
   * A disposable second upload for a 112px picture. Converts only the checked bytes, never reopens the caller's path. A PNG stays
   * one (it can be see-through); GIF and WebP get none, because a moving one would stand still.
   */
  private async thumbnail(bytes: Uint8Array, mime: string): Promise<string | undefined> {
    const type = /^image\/(jpeg|png)$/.exec(mime)?.[1]
    if (process.platform !== 'darwin' || bytes.length < 32 * 1024 || !type) return
    let dir: string | undefined
    try {
      dir = mkdtempSync(join(tmpdir(), 'talos-thumb-'))
      const source = join(dir, `in.${type}`)
      const out = join(dir, `out.${type}`)
      writeFileSync(source, bytes, { mode: 0o600 })
      const r = await runArgv(['/usr/bin/sips', '-Z', '448', '-s', 'format', type, source, '--out', out], 5000)
      const made = r.ok && readRegularFile(out, 512 * 1024)
      const small = made && type === 'jpeg' ? withoutCameraData(made) : made
      if (!small || small.length >= bytes.length) return
      const id = newId('md')
      await this.http.putMedia(id, small, fileSha256(small), mime, `preview.${type}`)
      return id
    } catch {
      // The original goes out even when the conversion or the smaller upload fails.
    } finally {
      if (dir) {
        try {
          rmSync(dir, { recursive: true, force: true })
        } catch {}
      }
    }
  }

  private readonly rehydrating = new Map<string, Promise<boolean>>()
  private rehydrateActive = 0
  private readonly rehydrateWaiters: Array<() => void> = []

  /**
   * `media.fetch{media_id}`: re-upload a file we know about. False when we do not have it. A second ask for a file that is
   * already going up joins the first (a Retry tap must not start another 50 MB PUT), and at most
   * `MAX_CONCURRENT_REHYDRATES` run at once, so a thread of old attachments is read one or two at a time, not all together.
   */
  rehydrate(mediaId: string): Promise<boolean> {
    const running = this.rehydrating.get(mediaId)
    if (running) return running
    const p = (async () => {
      if (this.rehydrateActive >= MAX_CONCURRENT_REHYDRATES)
        await new Promise<void>((resolve) => this.rehydrateWaiters.push(resolve))
      else this.rehydrateActive++
      try {
        return await this.rehydrateNow(mediaId)
      } finally {
        const next = this.rehydrateWaiters.shift()
        if (next) next()
        else this.rehydrateActive--
      }
    })().finally(() => this.rehydrating.delete(mediaId))
    this.rehydrating.set(mediaId, p)
    return p
  }

  /** When the owner's retention setting removed this download from the Mac (media-retention.ts), else undefined. */
  removedInfo(mediaId: string): { at: number; after_days: number } | undefined {
    if (!/^md_[0-9A-HJKMNP-TV-Z]{26}$/.test(mediaId)) return undefined
    const raw = readRegularFile(join(this.p.media, `${mediaId}.json`), 64 * 1024)
    if (!raw) return undefined
    try {
      const r = (JSON.parse(raw.toString('utf8')) as { removed?: { at?: unknown; after_days?: unknown } }).removed
      return r && typeof r.at === 'number' && typeof r.after_days === 'number'
        ? { at: r.at, after_days: r.after_days }
        : undefined
    } catch {
      return undefined
    }
  }

  private async rehydrateNow(mediaId: string): Promise<boolean> {
    if (!/^md_[0-9A-HJKMNP-TV-Z]{26}$/.test(mediaId)) return false
    const meta = join(this.p.media, `${mediaId}.json`)
    // both reads go through the safe handle (no link followed, O_NONBLOCK): a named pipe swapped in for the uploaded file
    // or the sidecar must answer false, not freeze the bridge
    const rawMeta = readRegularFile(meta, 64 * 1024)
    if (!rawMeta) return false
    const { path, ref, headers } = JSON.parse(rawMeta.toString('utf8')) as {
      path: string
      ref: AttachmentRefT
      /** MCP apps: the `X-Talos-App-Csp` the page was first uploaded with; a re-upload without it would 404 at the relay. */
      headers?: Record<string, string>
    }
    const bytes = readRegularFile(path, MAX_FILE_BYTES)
    if (!bytes || fileSha256(bytes) !== ref.sha256) return false
    await this.http.putMedia(mediaId, bytes, ref.sha256, ref.mime, ref.name, headers ?? {})
    return true
  }

  /** The kept copy of an attachment as it was sent (never the JPEG made of an iPhone photo), fetched once more when it is not here. Throws. */
  async original(ref: AttachmentRefT): Promise<string> {
    const kept = () => {
      const raw = readRegularFile(join(this.p.media, `${ref.media_id}.json`), 64 * 1024)
      const path: unknown = raw && (JSON.parse(raw.toString('utf8')) as { path?: unknown }).path
      const bytes = typeof path === 'string' ? readRegularFile(path, MAX_FILE_BYTES) : null
      return bytes && fileSha256(bytes) === ref.sha256 ? (path as string) : null
    }
    if (this.removedInfo(ref.media_id)) throw new MediaError(`${ref.media_id} was removed`)
    const here = kept()
    if (here) return here
    await this.download(ref)
    const got = kept()
    if (!got) throw new MediaError(`cannot keep ${ref.media_id}`)
    return got
  }

  /** Puts away an upload this Mac made (read aloud, after its 12 hours): its file, its index and the relay's copy. Each step alone may fail. */
  async forget(mediaId: string): Promise<void> {
    if (!/^md_[0-9A-HJKMNP-TV-Z]{26}$/.test(mediaId)) return
    const meta = join(this.p.media, `${mediaId}.json`)
    const raw = readRegularFile(meta, 64 * 1024)
    try {
      const { path } = JSON.parse(raw?.toString('utf8') ?? '{}') as { path?: unknown }
      const dir = existsSync(this.p.media) ? realpathSync(this.p.media) : this.p.media
      // only a file in the media folder: the index of an upload made from elsewhere names the owner's own file
      if (typeof path === 'string' && dirname(path) === dir) removeFile(path)
    } catch {
      // not ours to remove
    }
    removeFile(meta)
    await this.http
      .deleteMedia(mediaId)
      .catch((e) => this.log?.warn('relay copy not removed', { error: (e as Error).message }))
  }

  /**
   * True when this Mac still holds the bytes of an upload it made (the sidecar is there and the file it names is not empty).
   * Kept audio is pruned after a week, so a cached answer must check before it is trusted.
   */
  hasKept(mediaId: string): boolean {
    if (!/^md_[0-9A-HJKMNP-TV-Z]{26}$/.test(mediaId)) return false
    const rawMeta = readRegularFile(join(this.p.media, `${mediaId}.json`), 64 * 1024)
    if (!rawMeta) return false
    try {
      const { path } = JSON.parse(rawMeta.toString('utf8')) as { path?: unknown }
      return typeof path === 'string' && statSync(path).size > 0
    } catch {
      return false
    }
  }

  /** Saves bytes we produced (e.g. TTS) and uploads them. */
  async uploadBytes(
    bytes: Uint8Array,
    name: string,
    mime: string,
    role: 'attachment' | 'voice_reply',
  ): Promise<AttachmentRefT> {
    const id = newId('md')
    const path = join(this.p.media, `${id}${extname(name)}`)
    writeFileSync(path, bytes, { mode: 0o600 })
    try {
      return await this.upload(path, { role, name, mime })
    } catch (error) {
      // On success the sidecar points to this file for rehydration.
      removeFile(path)
      throw error
    }
  }
}
