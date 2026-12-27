// Local development helper: runs a real Postgres (embedded binaries) when Docker is unavailable.
// Usage: npx tsx scripts/local-db.ts   (keeps running; Ctrl+C to stop)
import EmbeddedPostgres from 'embedded-postgres';
import fs from 'node:fs';

const dir = './.localdb';
const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'tomato', password: 'tomato', port: 5433, persistent: true });
if (!fs.existsSync(dir)) await pg.initialise();
await pg.start();
try { await pg.createDatabase('tomato'); } catch { /* exists */ }
try { await pg.createDatabase('tomato_test'); } catch { /* exists */ }
console.log('Postgres ready: postgres://tomato:tomato@localhost:5433/tomato');
const stop = async () => { await pg.stop(); process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
