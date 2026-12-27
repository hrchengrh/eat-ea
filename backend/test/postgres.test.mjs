// PostgreSQL persistence tests. No live Postgres needed: a fake pool
// implements the three statements store.ts issues, which verifies seeding,
// debounced upserts, and that admin-style edits survive a "restart"
// (closeDb + initDbWithPool against the same fake table).
// Set TEST_DATABASE_URL to also run a real boot against a real database.
import assert from 'node:assert';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

process.env.DATABASE = 'data/db.postgres-test.json';
delete process.env.DATABASE_URL;
try { fs.unlinkSync(process.env.DATABASE); } catch {}
try { fs.unlinkSync(process.env.DATABASE + '.bak'); } catch {}

const store = await import('../dist/store.js');
const { parseDatabaseUrl, PG_CREATE_TABLE_SQL, PG_SELECT_SQL, PG_UPSERT_SQL, PG_DB_KEY } = store;

// --- DATABASE_URL parsing ---
assert.deepStrictEqual(
  parseDatabaseUrl('postgresql://user:secret@ep-example.aws.neon.tech/eatdb?sslmode=require'),
  { ssl: true, host: 'ep-example.aws.neon.tech', database: 'eatdb' });
assert.strictEqual(parseDatabaseUrl('postgres://user:secret@db.example.com/eatdb').ssl, true, 'hosted PG defaults to TLS');
assert.strictEqual(parseDatabaseUrl('postgres://user:secret@localhost:5432/eatdb').ssl, false, 'localhost defaults to no TLS');
assert.strictEqual(parseDatabaseUrl('postgres://user:secret@db.example.com/eatdb?sslmode=disable').ssl, false);
assert.throws(() => parseDatabaseUrl('not a url'), /DATABASE_URL/);
assert.throws(() => parseDatabaseUrl('mysql://user:secret@db.example.com/eatdb'), /postgres/);
assert.throws(() => parseDatabaseUrl('postgres://user:secret@db.example.com/'), /資料庫名稱/);
console.log('✓ DATABASE_URL 解析：Neon TLS、localhost 無 TLS、sslmode=disable、壞字串拒絕');

// --- SQL shape ---
assert.match(PG_CREATE_TABLE_SQL, /CREATE TABLE IF NOT EXISTS eat_kv/);
assert.match(PG_CREATE_TABLE_SQL, /value jsonb NOT NULL/);
assert.match(PG_SELECT_SQL, /WHERE key = \$1/);
assert.match(PG_UPSERT_SQL, /ON CONFLICT \(key\) DO UPDATE/);
assert.match(PG_UPSERT_SQL, /\$2::jsonb/);
console.log('✓ SQL：建表 / 讀取 / upsert 形狀正確');

// --- Fake pool with eat_kv semantics ---
function fakePool() {
  const table = new Map();
  const calls = [];
  return {
    table, calls,
    async query(text, params = []) {
      calls.push(text);
      if (text === PG_CREATE_TABLE_SQL) return { rows: [] };
      if (text === PG_SELECT_SQL) {
        return { rows: table.has(params[0]) ? [{ value: JSON.parse(table.get(params[0])) }] : [] };
      }
      if (text === PG_UPSERT_SQL) { table.set(params[0], params[1]); return { rows: [] }; }
      throw new Error('unexpected SQL: ' + text);
    },
    async end() {},
  };
}

// First boot on empty DB: seeds from (absent) JSON file, writes one row.
const pool = fakePool();
await store.initDbWithPool(pool, 'fake/eatdb');
assert.strictEqual(store.usingPostgres(), true);
assert.ok(pool.table.has(PG_DB_KEY), 'empty database is initialised with a db row');

// Admin-style edits: catalog price + an AI key row, then saveDb (debounced).
const db = store.getDb();
db.catalog = { schemaVersion: 1, categories: [], strategies: [{ id: 'grid-recovery', plans: [{ priceEAT: 170 }] }], modules: [] };
db.aiKeys.push({ id: 'k1', label: '隊員A', masked: '…1234', enc: { iv: 'a', tag: 'b', data: 'c' }, status: 'active', usageCount: 0, successCount: 0, failCount: 0, lastUsedAt: null, lastError: null, createdAt: new Date().toISOString() });
store.saveDb();
store.saveDb();
await store.flushDb();
const upserts = pool.calls.filter(c => c === PG_UPSERT_SQL).length;
assert.ok(upserts >= 2 && upserts <= 3, `debounced upserts, got ${upserts}`);

// "Restart": close and re-init against the same table — edits must survive.
await store.closeDb();
assert.strictEqual(store.usingPostgres(), false);
await store.initDbWithPool(pool, 'fake/eatdb');
assert.strictEqual(store.getDb().catalog.strategies[0].plans[0].priceEAT, 170, 'catalog edit survives restart');
assert.strictEqual(store.getDb().aiKeys.length, 1, 'AI key survives restart');
assert.strictEqual(store.getDb().aiKeys[0].label, '隊員A');
await store.closeDb();
console.log('✓ Postgres 模式：空庫初始化、後台修改寫入、重啟後金鑰與價格還在');

// --- JSON fallback still works (no DATABASE_URL) ---
const jsonDb = store.loadDb();
assert.ok(Array.isArray(jsonDb.strategies));
store.saveDb();
assert.ok(fs.existsSync(process.env.DATABASE), 'JSON file written in fallback mode');
console.log('✓ 無 DATABASE_URL 時退回 JSON 檔');

// --- Server boot: JSON mode serves; bad DATABASE_URL fails fast, no leak ---
function boot(env) {
  const child = spawn('node', ['dist/index.js'], { env, stdio: 'pipe' });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  return { child, output: () => out };
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function waitHealth(port, child) {
  for (let i = 0; i < 40; i++) {
    if (child.exitCode !== null) return false;
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) return true; } catch {}
    await wait(250);
  }
  return false;
}

{
  const env = { ...process.env, DATABASE: 'data/db.postgres-test.json', PORT: '4571' };
  delete env.DATABASE_URL;
  const { child } = boot(env);
  assert.ok(await waitHealth(4571, child), 'JSON-mode server boots');
  child.kill('SIGTERM');
  await new Promise(r => child.on('exit', r));
  console.log('✓ JSON 模式伺服器正常啟動');
}

for (const [name, url] of [
  ['格式錯誤', 'postgres://user:FAKEPASSWORD@'],
  ['連不上', 'postgres://user:FAKEPASSWORD@127.0.0.1:1/eatdb?sslmode=disable'],
]) {
  const env = { ...process.env, DATABASE: 'data/db.postgres-test.json', PORT: '4572', DATABASE_URL: url };
  const { child, output } = boot(env);
  const code = await Promise.race([
    new Promise(r => child.on('exit', r)),
    wait(20000).then(() => 'timeout'),
  ]);
  assert.notStrictEqual(code, 'timeout', `${name} DATABASE_URL 應快速失敗`);
  assert.notStrictEqual(code, 0, `${name} DATABASE_URL 應以非零碼結束`);
  assert.ok(!output().includes('FAKEPASSWORD'), 'log 不可洩漏 DATABASE_URL 密碼');
  console.log(`✓ DATABASE_URL ${name}：快速失敗且不洩漏密碼`);
}

// --- Optional real-database boot ---
if (process.env.TEST_DATABASE_URL) {
  const env = { ...process.env, PORT: '4573', DATABASE_URL: process.env.TEST_DATABASE_URL };
  const { child } = boot(env);
  assert.ok(await waitHealth(4573, child), 'real Postgres boot');
  const r = await fetch('http://127.0.0.1:4573/api/v1/catalog');
  assert.ok(r.ok, 'catalog served from Postgres-backed db');
  child.kill('SIGTERM');
  await new Promise(r2 => child.on('exit', r2));
  console.log('✓ 真實 PostgreSQL 啟動與目錄讀取');
} else {
  console.log('（略過真實 PostgreSQL 測試：未設 TEST_DATABASE_URL）');
}

console.log('postgres tests passed');
