// The removed "Undo to here" kept copies of files in <Talos home>/undo. They are deleted once, after a healthy start
// (server.ts). That one folder and nothing else; a link is removed as a link and never followed. No git runs here.
import type { Stats } from 'node:fs'
import { chmod, lchmod, lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Logger } from './log.ts'

// lchmod cannot follow a link put there after the lstat; Linux has none
const chmodFolder = process.platform === 'darwin' ? lchmod : chmod

/** Never throws. No folder: nothing done and nothing said. What could not go is left for the next start. */
export async function removeUndoCopies(home: string, log: Logger): Promise<void> {
  const sum = { files: 0, bytes: 0, left: 0, code: '' }
  const failed = (e: unknown) => {
    const code = (e as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    if (code === 'ENOENT') return true // already gone
    sum.left++
    sum.code ||= code
    return false
  }
  // a folder above that was swapped for a link leads to another inode
  const still = async (dir: string, was: Stats) => {
    const now = await lstat(dir)
    if (!now.isDirectory() || now.ino !== was.ino || now.dev !== was.dev)
      throw Object.assign(new Error('folder was replaced'), { code: 'EMOVED' })
  }
  const remove = async (path: string, parent: Stats): Promise<boolean> => {
    try {
      await still(dirname(path), parent)
      const st = await lstat(path)
      if (!st.isDirectory()) {
        await unlink(path)
        sum.files++
        // a file with another name somewhere frees nothing
        if (st.isFile() && st.nlink === 1) sum.bytes += st.size
        return true
      }
      if (st.dev !== parent.dev) throw Object.assign(new Error('another disk is mounted here'), { code: 'EXDEV' })
      if ((st.mode & 0o700) !== 0o700) await chmodFolder(path, st.mode | 0o700)
      await still(path, st)
      let empty = true
      for (const name of await readdir(path)) empty = (await remove(join(path, name), st)) && empty
      if (!empty) return false
      await still(dirname(path), parent)
      await rmdir(path)
      return true
    } catch (e) {
      return failed(e)
    }
  }

  try {
    const root = await realpath(home)
    const top = join(root, 'undo')
    if (!(await lstat(top)).isDirectory()) {
      log.warn('old undo copies left alone: undo is a link or not a folder')
      return
    }
    await remove(top, await lstat(root))
  } catch (e) {
    if (failed(e)) return
  }
  const { left, code, ...freed } = sum
  if (left) log.warn('old undo copies: not all could be deleted, the next start goes on', { left, code, ...freed })
  else log.info('old undo copies deleted', freed)
}
