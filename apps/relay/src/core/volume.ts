// Room on the relay's volume (#2327): when it counts as nearly full, and the reserve no upload may take, so the database can
// always grow (a full volume refuses every message, and the hourly clean-up needs room too).
import { statfsSync } from 'node:fs'
import { DISK_LOW_BYTES } from '@talos-app/protocol'
import type { RelayEnv } from '../env.ts'

const MIB = 1024 * 1024

/** What the file system says about the data folder's volume, in bytes. `free` is what this process may still write. */
export type DiskSpace = { free: number; total: number }

/** An upload that would leave less than this free is refused (507 `RELAY_STORAGE_LOW`). */
export const UPLOAD_RESERVE_BYTES = 64 * MIB

/** Null when the file system does not say, or says nothing usable: the callers then do as they did before it was asked. */
export function readDiskSpace(dataDir: string): DiskSpace | null {
  try {
    const st = statfsSync(dataDir)
    const free = Number(st.bavail) * Number(st.bsize)
    const total = Number(st.blocks) * Number(st.bsize)
    return Number.isFinite(free) && Number.isFinite(total) && free >= 0 && total > 0 ? { free, total } : null
  } catch {
    return null
  }
}

/**
 * The volume is nearly full below this: 15% or 200 MB, whichever is larger, but never more than half of the volume, nor than the
 * 2 GB at which a Mac's own disk counts as nearly full. A relay that runs on a Mac shares that whole disk, where 15% is a lot of room.
 */
export const lowSpaceBytes = (total: number): number =>
  Math.min(Math.max(total * 0.15, 200 * MIB), DISK_LOW_BYTES, total / 2)

export const hasRoomFor = (space: DiskSpace | null, bytes: number): boolean =>
  space === null || space.free - bytes >= UPLOAD_RESERVE_BYTES

/**
 * Why the owner is told "Relay storage is nearly full", or null. `free_low` = little free space on the volume; `cap` = the
 * relay's own files passed VOLUME_SOFT_CAP_MB, which counts only when set by hand, or when free space cannot be read.
 */
export function storageProblem(
  env: Pick<RelayEnv, 'VOLUME_SOFT_CAP_MB' | 'VOLUME_SOFT_CAP_SET'>,
  space: DiskSpace | null,
  ownBytes: () => number,
): 'free_low' | 'cap' | null {
  if (space && space.free < lowSpaceBytes(space.total)) return 'free_low'
  if (space && !env.VOLUME_SOFT_CAP_SET) return null
  return ownBytes() > env.VOLUME_SOFT_CAP_MB * MIB ? 'cap' : null
}
