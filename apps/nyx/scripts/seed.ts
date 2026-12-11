// Invented data only. Run: npm run seed  (NYX_ADMIN_URL, NYX_APP_PASSWORD optional; local compose defaults)
import pg from 'pg';
import { migrate } from '../src/migrate.ts';

const url = process.env.NYX_ADMIN_URL ?? 'postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432/nyx';
const appPassword = process.env.NYX_APP_PASSWORD ?? 'nyx_app_dev_only';
const COMPANY = '00000000-0000-0000-0000-00000000c0c0';
const pool = new pg.Pool({ connectionString: url, max: 2 });
await migrate(pool, appPassword);

if ((await pool.query('select count(*)::int n from nyx.users')).rows[0].n > 0) {
  console.log('already seeded; nothing to do');
  await pool.end();
  process.exit(0);
}
const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
const user = async (h: string, n: string) => (await q('insert into nyx.users (handle, display_name) values ($1,$2) returning id', [h, n]))[0].id as string;
const ana = await user('ana', 'Ana'); const ben = await user('ben', 'Ben'); const cleo = await user('cleo', 'Cleo');
const atlas = (await q("insert into nyx.teams (name) values ('Atlas') returning id"))[0].id as string;
await q('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,true),($1,$3,false)', [atlas, ana, ben]);
await q('insert into nyx.team_members (team_id, user_id, curator) values ($1,$2,true)', [COMPANY, ana]); // company curator

type P = { place: 'mine' | 'team' | 'company'; owner: string; title: string; one: string; body: string; aliases?: string[]; checked?: string; review?: string; team?: string };
const add = async (p: P) => (await q(
  `insert into nyx.pages (place, owner_user, team_id, title, one_line, aliases, body, source, source_date, checked_date, review_by)
   values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
  [p.place, p.owner, p.team ?? null, p.title, p.one, p.aliases ?? [], p.body, p.place === 'mine' ? null : 'studio notebook',
   p.place === 'mine' ? null : '2031-03-01', p.checked ?? '2031-03-01', p.review ?? '2999-01-01']))[0].id as string;

// company (7)
await add({ place: 'company', owner: ana, title: 'Studio opening hours', one: 'When the studio is open', body: 'Open nine to five on weekdays. Closed on market days.' });
await add({ place: 'company', owner: ana, title: 'Glaze mixing ratio', one: 'Standard glaze to water ratio', aliases: ['glaze ratio'], body: 'Three parts glaze to one part water. Stir for two minutes.', checked: '2031-01-10' });
await add({ place: 'company', owner: ben, title: 'Kiln safety checklist', one: 'Before every firing', aliases: ['firing checklist'], body: 'Check shelves, wash cones, clear the vents, log the start time.' });
await add({ place: 'company', owner: ana, title: 'Clay storage', one: 'Where the clay lives', body: 'Wrap in plastic, store on the low rack, label with the delivery date.' });
await add({ place: 'company', owner: ana, title: 'Fire exits', one: 'Where to go', body: 'Two exits: the front door and the loading bay.' });
await add({ place: 'company', owner: ben, title: 'Wheel maintenance', one: 'Monthly wheel care', body: 'Oil the bearings, check the belt, wipe the splash pan.' });
await add({ place: 'company', owner: ana, title: 'Visitor tours', one: 'How to run a tour', body: 'Start at the gallery, finish at the wheel room, keep it to twenty minutes.' });
// team Atlas (6)
const t = (title: string, one: string, body: string, owner = ana, extra: Partial<P> = {}) => add({ place: 'team', owner, team: atlas, title, one, body, ...extra });
await t('Atlas firing rota', 'Who fires on which day', 'Mondays Ana, Wednesdays Ben, Fridays shared.');
await t('Atlas glaze trials', 'Open glaze experiments', 'Trial tiles live on the second shelf; note the cone number.');
await t('Atlas order list', 'Supplies to reorder', 'Cones, sponges, wire cutters.', ben);
await t('Atlas market stall plan', 'Stall layout for market days', 'Tables in an L shape, mugs at the front.');
await t('Atlas shelf labels', 'Label rules for the shelves', 'Name, date, and cone on every piece.', ben);
await t('Atlas old kiln manual', 'Manual for the retired kiln', 'Kept for reference.', ben, { review: '2001-06-01' }); // the expired one
// mine (9)
await add({ place: 'mine', owner: ana, title: 'Ana tile ideas', one: 'Sketch notes', body: 'Hex tiles with a matte blue glaze.' });
await add({ place: 'mine', owner: ana, title: 'Ana workshop outline', one: 'Beginner class plan', body: 'Pinch pots first, then coils.' });
await add({ place: 'mine', owner: ana, title: 'Ana supplier contacts', one: 'Who sells what', body: 'Cones from the north depot.' });
await add({ place: 'mine', owner: ben, title: 'Glaze mixing ratio', one: 'My own ratio', aliases: ['glaze ratio'], body: 'Two parts glaze to one part water works better for me.', checked: '2031-05-20' }); // conflicts with the company page
await add({ place: 'mine', owner: ben, title: 'Ben cone chart', one: 'Cone temperatures', body: 'Cone 04 for bisque, cone 6 for glaze.' });
await add({ place: 'mine', owner: ben, title: 'Ben cleaning rota', one: 'Cleaning swap list', body: 'Sinks on Thursday.' });
await add({ place: 'mine', owner: cleo, title: 'Cleo mug designs', one: 'Handle shapes', body: 'Ear handles hold best.' });
await add({ place: 'mine', owner: cleo, title: 'Cleo class notes', one: 'Notes from a throwing class', body: 'Center the clay before opening.' });
await add({ place: 'mine', owner: cleo, title: 'Cleo gift list', one: 'Handmade gifts', body: 'Small bowls for the neighbours.' });

// one open proposal: Ben proposes a change to an Atlas page owned by Ana
const rota = (await q("select id, version from nyx.pages where title = 'Atlas firing rota'"))[0];
await q(`insert into nyx.proposals (page_id, place, team_id, base_version, title, body, reason, source, source_date, proposer)
         values ($1,'team',$2,$3,'Atlas firing rota','Mondays Ana, Wednesdays Ben, Fridays shared, Saturdays by request.','Saturday firings started','team meeting','2031-04-02',$4)`,
  [rota.id, atlas, rota.version, ben]);
// one brief for Ana, partial, unread
await q(`insert into nyx.pages (place, owner_user, title, one_line, body, checked_date, page_type, brief_state, brief_missing)
         values ('mine',$1,'Brief for 2031-06-02','Morning brief','Two kilns to unload, one order to place.','2031-06-02','brief','partial','{calendar}')`, [ana]);
console.log('seeded: 3 users, team Atlas, company space, pages, 1 open proposal, 1 expired page, 1 brief');
await pool.end();
