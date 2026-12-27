// AI key pool + iAI proxy test with a local mock iAI server.
// First key gets HTTP 429 (quota exhausted) -> pool must mark it exhausted
// and rotate to the second key, which succeeds. Keys must be stored
// encrypted and only ever returned masked.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { ethers } from 'ethers';

const PORT = '4573';
const MOCK_PORT = 4574;
const BASE = `http://127.0.0.1:${PORT}`;
const adminWallet = ethers.Wallet.createRandom();
const KEY_A = 'sk-testkey-aaaa1111';
const KEY_B = 'sk-testkey-bbbb2222';
const seenAuth = [];

const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    seenAuth.push(req.headers.authorization || '');
    if ((req.headers.authorization || '').includes(KEY_A)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'quota exceeded' } }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '```mql5\n// mock EA\nvoid OnTick() {}\n```' } }] }));
  });
});
await new Promise(r => mock.listen(MOCK_PORT, '127.0.0.1', r));

try { fs.unlinkSync('data/db.ai-keypool-test.json'); } catch {}
const server = spawn('node', ['dist/index.js'], {
  env: {
    ...process.env,
    DATABASE: 'data/db.ai-keypool-test.json',
    PORT,
    ADMIN_ADDRESSES: adminWallet.address,
    JWT_SECRET: crypto.randomBytes(32).toString('hex'),
    AI_SECRET_KEY: crypto.randomBytes(32).toString('hex'),
    IAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/aihub/v1`,
    IAI_API_KEYS: '', IAI_API_KEY: '', // no env seeding in this test (local .env may carry one)
  },
  stdio: 'pipe',
});
const wait = ms => new Promise(r => setTimeout(r, ms));
let up = false;
for (let i = 0; i < 30; i++) { await wait(300); try { const r = await fetch(`${BASE}/health`); if (r.ok) { up = true; break; } } catch {} }
assert.ok(up, 'server did not start');

const j = async (p, o) => { const r = await fetch(BASE + p, o); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const post = (p, body, token) => j(p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

try {
  // admin login
  let r = await j(`/api/v1/admin/nonce?address=${adminWallet.address}`);
  const signature = await adminWallet.signMessage(r.body.message);
  r = await post('/api/v1/admin/login', { address: adminWallet.address, signature });
  assert.strictEqual(r.status, 200);
  const token = r.body.token;

  // anonymous cannot list keys
  r = await j('/api/v1/admin/ai-keys');
  assert.strictEqual(r.status, 401);
  console.log('✓ ai-keys without admin token -> 401');

  // add two keys
  r = await post('/api/v1/admin/ai-keys', { label: '同學A', apiKey: KEY_A }, token);
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.key.masked, '…1111');
  assert.ok(!JSON.stringify(r.body).includes(KEY_A), 'plaintext key leaked in add response');
  const idA = r.body.key.id;
  r = await post('/api/v1/admin/ai-keys', { label: '同學B', apiKey: KEY_B, model: 'Furen-coder' }, token);
  assert.strictEqual(r.status, 201);
  const idB = r.body.key.id;
  console.log('✓ add keys: masked only, no plaintext in response');

  // duplicate rejected
  r = await post('/api/v1/admin/ai-keys', { label: '重複', apiKey: KEY_A }, token);
  assert.strictEqual(r.status, 409);
  console.log('✓ duplicate key -> 409');

  // db file holds ciphertext only
  const dbRaw = fs.readFileSync('data/db.ai-keypool-test.json', 'utf8');
  assert.ok(!dbRaw.includes(KEY_A) && !dbRaw.includes(KEY_B), 'plaintext key in db file');
  console.log('✓ db file: encrypted only, no plaintext keys');

  // generate: free quota, rotates A(429) -> B(success)
  r = await post('/api/v1/ai/generate', { user: 'tester', idea: '黃金 RSI 跌破 30 做多', symbol: 'XAUUSD', timeframe: 'M15' });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.engine, 'iai');
  assert.ok(r.body.code.includes('OnTick'));
  assert.strictEqual(r.body.free, true);
  assert.strictEqual(r.body.freeLeft, 2);
  assert.strictEqual(seenAuth.length, 2, 'should try key A then key B');
  console.log('✓ generate via pool: 429 key rotated, second key succeeded, free quota counted');

  // list shows A exhausted, B used once
  r = await j('/api/v1/admin/ai-keys', { headers: { Authorization: `Bearer ${token}` } });
  const a = r.body.keys.find(k => k.id === idA);
  const b = r.body.keys.find(k => k.id === idB);
  assert.strictEqual(a.status, 'exhausted');
  assert.strictEqual(b.status, 'active');
  assert.strictEqual(b.successCount, 1);
  assert.ok(!JSON.stringify(r.body).includes(KEY_B));
  console.log('✓ list: A exhausted, B active with usage, still masked');

  // reset A back to active
  r = await post(`/api/v1/admin/ai-keys/${idA}/reset`, {}, token);
  assert.strictEqual(r.status, 200);
  r = await j('/api/v1/admin/ai-keys', { headers: { Authorization: `Bearer ${token}` } });
  assert.strictEqual(r.body.keys.find(k => k.id === idA).status, 'active');
  console.log('✓ reset exhausted key -> active');

  // delete B, then generate uses A only -> 429 -> template fallback labelled
  r = await j(`/api/v1/admin/ai-keys/${idB}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  assert.strictEqual(r.status, 200);
  r = await post('/api/v1/ai/generate', { user: 'tester', idea: '均線交叉做多', symbol: 'EURUSD', timeframe: 'H1' });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.body.engine, 'template-fallback');
  assert.ok(r.body.warning.includes('金鑰池'));
  console.log('✓ delete key; pool exhausted -> labelled template fallback');

  // free quota: tester used 2, one more free, fourth must 402
  r = await post('/api/v1/ai/generate', { user: 'tester', idea: '突破前高做多' });
  assert.strictEqual(r.body.freeLeft, 0);
  r = await post('/api/v1/ai/generate', { user: 'tester', idea: '再來一次' });
  assert.strictEqual(r.status, 402);
  console.log('✓ free quota: 3/day enforced by backend, 4th -> 402');

  console.log('ai-keypool.test.mjs: all checks passed');
} finally {
  server.kill();
  mock.close();
  try { fs.unlinkSync('data/db.ai-keypool-test.json'); } catch {}
  try { fs.unlinkSync('data/db.ai-keypool-test.json.bak'); } catch {}
}
