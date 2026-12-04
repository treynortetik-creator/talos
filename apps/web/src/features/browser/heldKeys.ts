// The keys this page has sent DOWN to the Mac and not yet UP (by `code`, or by `key` when a code is empty), so that a view that loses
// the keyboard can let go of them: a Shift that went down and whose keyup went to another window would stay held in the agent's
// Chrome. Names only, never what was typed into a field: a key's name and code are all it keeps, for as long as the key is down.
import { BROWSER_MODS } from '@talos-app/protocol'
import type { BrowserEv } from './types.ts'

type Mod = (typeof BROWSER_MODS)[number]
type Key = Extract<BrowserEv, { type: 'key' }>
const MOD_OF_KEY: Record<string, Mod> = { Alt: 'alt', Control: 'ctrl', Meta: 'meta', Shift: 'shift' }
const modOf = (key: string): Mod | undefined => (Object.hasOwn(MOD_OF_KEY, key) ? MOD_OF_KEY[key] : undefined)

/** What names a key while it is down: its code, or its key when the code is empty. Left and right modifiers have their own codes. */
export const keyId = (ev: Pick<Key, 'key' | 'code'>): string => ev.code || ev.key

export class HeldKeys {
  /** Each key with the number of keydowns sent for it and not yet taken back (auto-repeat sends several). */
  private down = new Map<string, { ev: Key; n: number }>()

  has(id: string): boolean {
    return this.down.has(id)
  }
  /** A keydown went out (or a keyup that never left is still owed): one more. */
  press(ev: Key): void {
    const id = keyId(ev)
    this.down.set(id, { ev: { ...ev, mods: [], down: true }, n: (this.down.get(id)?.n ?? 0) + 1 })
  }
  /** A keyup went out: the key is up, whatever repeats there were. */
  lift(id: string): void {
    this.down.delete(id)
  }
  /** A keydown that never left: one fewer, and the key is not held once none is left. */
  unsent(id: string): void {
    const k = this.down.get(id)
    if (!k) return
    if (k.n <= 1) this.down.delete(id)
    else k.n--
  }
  clear(): void {
    this.down.clear()
  }

  /** The modifiers of the keys down now but those in `except`, in the protocol's order (a modifier on both sides counts once). */
  private heldMods(except: ReadonlySet<string>): Mod[] {
    const held = new Set<Mod>()
    for (const [id, { ev: k }] of this.down) {
      const m = except.has(id) ? undefined : modOf(k.key)
      if (m) held.add(m)
    }
    return BROWSER_MODS.filter((m) => held.has(m))
  }

  /**
   * The keyups that let go of the keys still down, and the keys no longer held. The other keys come first, each with the modifiers
   * then held; the modifier keys come last, each with the modifiers still held after it. `keep` stays down (a Meta whose own keyup is
   * on its way). `plainOnly` lets go of no modifier key (a Meta coming up must not release a Shift that is still held).
   */
  release(opts: { keep?: string; plainOnly?: boolean } = {}): Key[] {
    const gone = new Set<string>()
    const plain: Key[] = []
    const modifiers: Key[] = []
    for (const [id, { ev: k }] of this.down) {
      if (id === opts.keep) continue
      if (modOf(k.key)) {
        if (!opts.plainOnly) modifiers.push(k)
      } else plain.push(k)
    }
    const out: Key[] = []
    for (const k of plain) out.push({ ...k, mods: this.heldMods(gone), down: false })
    for (const k of plain) gone.add(keyId(k))
    for (const k of modifiers) {
      gone.add(keyId(k))
      out.push({ ...k, mods: this.heldMods(gone), down: false })
    }
    for (const k of out) this.down.delete(keyId(k))
    return out
  }
}
