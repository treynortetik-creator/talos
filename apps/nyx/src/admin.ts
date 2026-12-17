import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { type Clock, systemClock } from './clock.ts';
import { DAY_MS, PURGE_DAYS } from './purge.ts';

const USAGE = `usage:
  add-user <handle> <display name>
  add-team <name>
  add-member <team> <handle> [--curator]     (team "company" = the company space)
  remove-member <team> <handle>
  set-curator <team> <handle> <true|false>
  disable-user <handle> [--enable]
  end-sessions <handle>                      (sign the person out everywhere and end their Claude connections; the allow-list removal hook)
  set-config <company_name|backup_days> <value>
  purge-deleted                              (remove for good the Mine pages deleted more than 30 days ago; the server also does this once a day)
  set-password-link <handle>                 (prints a one-time /choose-password link, 72 hours; a new link kills older ones)
  semantic-status                            (meaning search: counts only, no page text: current pages, embedded per model id and length, still to do)`;

/** audit_log.user_id for admin actions: not a Nyx user, so it matches no one's own-rows view. */
export const ADMIN_ID = '00000000-0000-0000-0000-0000000000ad';

export async function endUserSessions(c: pg.PoolClient, uid: string) {
  await c.query('delete from nyx.oauth_requests where session_hash in (select id_hash from nyx.sessions where user_id=$1)', [uid]);
  const r = await c.query('delete from nyx.sessions where user_id = $1', [uid]);
  // The same transaction ends every OAuth connection (refresh families; their unused codes die with them). Access tokens already issued
  // live at most 15 minutes more; nothing else can be refreshed.
  const f = await c.query('update nyx.oauth_families set revoked_at = now() where user_id = $1 and revoked_at is null', [uid]);
  return { r, f };
}

/** Runs one admin command as the owner role (SET ROLE nyx_owner inside one transaction), never as nyx_app. */
export async function runAdmin(admin: pg.Pool, argv: string[], opts: { publicUrl?: string; clock?: Clock } = {}): Promise<string> {
  const [cmd, ...rest] = argv;
  const flags = rest.filter((a) => a.startsWith('--'));
  const args = rest.filter((a) => !a.startsWith('--'));
  const need = (n: number) => { if (args.length < n) throw new Error(USAGE); };
  const c = await admin.connect();
  try {
    await c.query('begin');
    await c.query('set local role nyx_owner');
    const user = async (h: string) => {
      const r = await c.query('select id from nyx.users where handle = $1', [h]);
      if (!r.rows[0]) throw new Error(`no such user: ${h}`);
      return r.rows[0].id as string;
    };
    const team = async (n: string) => {
      const r = await c.query('select id from nyx.teams where name = $1 limit 2', [n]);
      if (!r.rows[0]) throw new Error(`no such team: ${n}`);
      // org-managed teams may share a display name (migration 041): never pick one of them by guess
      if (r.rows.length > 1) throw new Error(`more than one team is called ${n}; nothing was changed`);
      return r.rows[0].id as string;
    };
    // Audit rows are written after RESET ROLE: the audit policy is for nyx_app only, and the admin login bypasses RLS.
    // who = the nil-ish ADMIN_ID (the admin is not a Nyx user); detail.admin = the database login that ran it.
    let note: { action: string; detail: Record<string, unknown> } | null = null;
    let msg: string;
    switch (cmd) {
      case 'add-user':
        need(2);
        await c.query('insert into nyx.users (handle, display_name) values ($1, $2)', [args[0], args.slice(1).join(' ')]);
        note = { action: 'admin_add_user', detail: { user: args[0] } };
        msg = `added user ${args[0]}`;
        break;
      case 'add-team':
        need(1);
        await c.query('insert into nyx.teams (name) values ($1)', [args[0]]);
        note = { action: 'admin_add_team', detail: { team: args[0] } };
        msg = `added team ${args[0]}`;
        break;
      case 'add-member': {
        need(2);
        const curator = flags.includes('--curator');
        await c.query(
          `insert into nyx.team_members (team_id, user_id, curator) values ($1, $2, $3)
           on conflict (team_id, user_id) do update set curator = excluded.curator`, [await team(args[0]), await user(args[1]), curator]);
        note = { action: 'admin_add_member', detail: { team: args[0], user: args[1], curator } };
        msg = `${args[1]} is now ${curator ? 'a curator' : 'a member'} of ${args[0]}`;
        break;
      }
      case 'remove-member': {
        need(2);
        const r = await c.query('delete from nyx.team_members where team_id = $1 and user_id = $2', [await team(args[0]), await user(args[1])]);
        note = { action: 'admin_remove_member', detail: { team: args[0], user: args[1], removed: !!r.rowCount } };
        msg = r.rowCount ? `removed ${args[1]} from ${args[0]}` : `${args[1]} was not in ${args[0]}`;
        break;
      }
      case 'set-curator': {
        need(3);
        if (!['true', 'false'].includes(args[2])) throw new Error(USAGE);
        const r = await c.query('update nyx.team_members set curator = $3 where team_id = $1 and user_id = $2',
          [await team(args[0]), await user(args[1]), args[2] === 'true']);
        if (!r.rowCount) throw new Error(`${args[1]} is not a member of ${args[0]}`);
        note = { action: 'admin_set_curator', detail: { team: args[0], user: args[1], curator: args[2] === 'true' } };
        msg = `${args[1]} curator=${args[2]} in ${args[0]}`;
        break;
      }
      case 'disable-user': {
        need(1);
        const off = !flags.includes('--enable');
        await c.query('update nyx.users set disabled = $2 where id = $1', [await user(args[0]), off]);
        note = { action: 'admin_disable_user', detail: { user: args[0], disabled: off } };
        msg = `${args[0]} is now ${off ? 'disabled' : 'enabled'}`;
        break;
      }
      case 'end-sessions': {
        need(1);
        const uid = await user(args[0]);
        const { r, f } = await endUserSessions(c, uid);
        note = { action: 'admin_end_sessions', detail: { user: args[0], sessions: r.rowCount, connections: f.rowCount } };
        msg = `ended ${r.rowCount} session(s) and ${f.rowCount} connection(s) of ${args[0]}`;
        break;
      }
      case 'purge-deleted': {
        const before = new Date((opts.clock ?? systemClock).now() - PURGE_DAYS * DAY_MS);
        const n = (await c.query('select nyx.purge_deleted($1) as n', [before])).rows[0].n as number;
        note = { action: 'admin_purge_deleted', detail: { pages: n } };
        msg = `removed ${n} deleted page(s) for good`;
        break;
      }
      case 'set-password-link': {
        need(1);
        const u = (await c.query('select id, disabled from nyx.users where handle = $1', [args[0]])).rows[0];
        if (!u) throw new Error(`no such user: ${args[0]}`);
        if (u.disabled) throw new Error(`${args[0]} is disabled`);
        const secret = randomBytes(32).toString('base64url');
        await c.query('delete from nyx.password_links where user_id = $1', [u.id]); // a new link kills the older ones
        await c.query('insert into nyx.password_links (secret_hash, user_id) values ($1, $2)', [createHash('sha256').update(secret).digest(), u.id]);
        note = { action: 'admin_set_password_link', detail: { user: args[0] } }; // never the secret
        msg = `${(opts.publicUrl ?? 'http://127.0.0.1:43940').replace(/\/$/, '')}/choose-password#s=${secret}&u=${args[0]}`;
        break;
      }
      case 'semantic-status': {
        const pages = Number((await c.query("select count(*)::int as n from nyx.pages where status = 'current'")).rows[0].n);
        if (!(await c.query("select to_regclass('nyx.page_embeddings') is not null as t")).rows[0].t) {
          msg = `pages (current): ${pages}\nmeaning search table: absent (this database has no pgvector; migrate skipped it)`;
          break;
        }
        const by = (await c.query("select e.model, e.dim, count(*)::int as n from nyx.page_embeddings e join nyx.pages p on p.id = e.page_id and p.version = e.page_version where p.status = 'current' group by 1, 2 order by 1, 2")).rows;
        const done = Number((await c.query("select count(distinct p.id)::int as n from nyx.pages p join nyx.page_embeddings e on e.page_id = p.id and e.page_version = p.version where p.status = 'current'")).rows[0].n);
        msg = [`pages (current): ${pages}`, ...by.map((r) => `embedded by ${r.model}, ${r.dim} numbers: ${r.n}`), `embedded (any model): ${done}`, `pending: ${pages - done}`].join('\n');
        break;
      }
      case 'set-config': {
        need(2);
        if (!['company_name', 'backup_days'].includes(args[0])) throw new Error(USAGE);
        const value = args.slice(1).join(' ');
        if (args[0] === 'backup_days' && !/^[1-9][0-9]{0,3}$/.test(value)) throw new Error('backup_days must be a whole number of days');
        await c.query('insert into nyx.config (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value', [args[0], value]);
        note = { action: 'admin_set_config', detail: { key: args[0] } };
        msg = `${args[0]} is now ${value}`;
        break;
      }
      default:
        throw new Error(USAGE);
    }
    if (note) {
      await c.query('reset role');
      await c.query('insert into nyx.audit_log (user_id, action, detail) values ($1, $2, $3)',
        [ADMIN_ID, note.action, { ...note.detail, admin: (await c.query('select session_user as u')).rows[0].u }]);
    }
    await c.query('commit');
    return msg;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
