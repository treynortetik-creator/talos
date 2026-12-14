// The by-hand way back: `node dist/snapshot.js snapshots` lists the database snapshots in DATA_DIR (default ./data);
// `node dist/snapshot.js restore-snapshot [name]` puts the newest, or the named one, in place of relay.sqlite.
// Stop the relay first. It prints for the operator, so it lives here and not in src (which only logs through the logger).
import { snapshotCommand } from '../src/snapshot.ts'

const [cmd, ...rest] = process.argv.slice(2)
if (cmd !== 'snapshots' && cmd !== 'restore-snapshot') {
  console.log('usage: snapshot.js snapshots | restore-snapshot [name]   (DATA_DIR as for the relay)')
  process.exit(2)
}
process.exit(snapshotCommand([cmd, ...rest], process.env.DATA_DIR || './data', (l) => console.log(l)))
