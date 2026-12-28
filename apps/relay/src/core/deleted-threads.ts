// What the relay forgets when the owner deletes a thread (its id is in the Mac's `deleted_threads`): the thread is on no list, so
// no screen can clear its unread. Counted, it would sit in the app icon's number with nothing behind it.
import type { AgentConfigT } from '@talos-app/protocol'
import type Database from 'better-sqlite3'
import type { Logger } from '../services.ts'
import { prunePageCopies } from './pages-store.ts'

/** The deleted ids of a config. An id that is listed as a thread is not deleted, whatever the record says: it can be seen. */
function deletedIds(config: AgentConfigT | null): ReadonlySet<string> {
  const listed = new Set(config?.threads.map((t) => t.id))
  return new Set((config?.deleted_threads ?? []).filter((id) => !listed.has(id)))
}

export class DeletedThreads {
  private ids: ReadonlySet<string> | null = null
  constructor(
    private db: Database.Database,
    private storedConfig: () => AgentConfigT | null,
  ) {}

  /** Read from the stored config when first asked, so a config write that is rolled back leaves nothing behind here. */
  has(threadId: string): boolean {
    this.ids ??= deletedIds(this.storedConfig())
    return this.ids.has(threadId)
  }

  /**
   * A config is being stored: takes its deleted threads' rows out of the unread count and drops their mark-unread flags. The
   * rows themselves stay.
   */
  onConfig(config: AgentConfigT): void {
    this.ids = null
    const ids = deletedIds(config)
    if (ids.size === 0) return
    this.db.transaction(() => {
      const counted = this.db
        .prepare('select distinct thread_id t from core_events where counts_unread = 1 and thread_id is not null')
        .all() as Array<{ t: string }>
      const uncount = this.db.prepare(
        'update core_events set counts_unread = 0 where thread_id = ? and counts_unread = 1',
      )
      for (const { t } of counted) if (ids.has(t)) uncount.run(t)
      const unflag = this.db.prepare('delete from core_state where key = ?')
      for (const id of ids) unflag.run(`manual_unread:${id}`)
      this.db
        .prepare(`delete from core_page_links where page_id in
        (select page_id from core_pages where thread_id in (select value from json_each(?)))`)
        .run(JSON.stringify([...ids]))
      prunePageCopies(this.db)
    })()
  }

  /**
   * Once at start: the Mac sends its config again only when it changed, so threads deleted under an older relay are cleared
   * here. A write that fails (a full disk) never stops the relay from starting.
   */
  atStart(log: Pick<Logger, 'warn'>): void {
    try {
      const config = this.storedConfig()
      if (config) this.onConfig(config)
    } catch (e) {
      log.warn({ err: e instanceof Error ? e.name : 'error' }, 'unread of deleted threads not cleared')
    }
  }
}
