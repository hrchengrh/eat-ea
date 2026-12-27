// AI free-quota counting: template fallback counts, quota endpoint matches
// generate responses, wallet+guest alias never resets the count.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';

const PORT = '4575';
const BASE = `http://127.0.0.1:${PORT}`;
try { fs.unlinkSync('data/db.ai-quota-test.json'); } catch {}
const server = spawn('node', ['dist/index.js'], {
  env: { ...process.env, DATABASE: 'data/db.ai-quota-test.json', PORT,
    JWT_SECRET: crypto.randomBytes(32).toString('hex'),
    AI_SECRET_KEY: crypto.randomBytes(32).toString('hex'),
    IAI_API_KEYS: '', IAI_API_KEY: '' },
  stdio: 'pipe',
});
const wait = ms => new Promise(r => setTimeout(r, ms));
let up = false;
for (let i = 0; i < 30; i++) { await wait(300); try { const r = await fetch(`${BASE}/health`); if (r.ok) { up = true; break; } } catch {} }
assert.ok(up, 'server did not start');
const j = async (p, o) => { const r = await fetch(BASE + p, o); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const post = (p, body) => j(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

try {
  // no keys in pool -> template fallback, still consumes free quota 3->2->1->0
  for (const left of [2, 1, 0]) {
    const r = await post('/api/v1/ai/generate', { user: 'anon-guest-1', idea: '突破前高做多' });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.engine, 'template-fallback');
    assert.strictEqual(r.body.free, true);
    assert.strictEqual(r.body.freeLeft, left);
    assert.strictEqual(r.body.freeUsed, 3 - left);
    assert.strictEqual(r.body.usedToday, 3 - left);
  }
  console.log('✓ template fallback counts: freeLeft 2,1,0');

  let r = await j('/api/v1/ai/quota?user=anon-guest-1');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(
    { freeLeft: r.body.freeLeft, freeUsed: r.body.freeUsed, usedToday: r.body.usedToday },
    { freeLeft: 0, freeUsed: 3, usedToday: 3 });
  console.log('✓ GET /ai/quota matches generate responses');

  r = await post('/api/v1/ai/generate', { user: 'anon-guest-1', idea: '再來一次' });
  assert.strictEqual(r.status, 402);
  assert.strictEqual(r.body.freeLeft, 0);
  console.log('✓ 4th generation -> 402');

  // guest generates once, then connects wallet: alias keeps the count
  r = await post('/api/v1/ai/generate', { user: 'anon-guest-2', idea: '均線交叉做多' });
  assert.strictEqual(r.body.freeLeft, 2);
  const wallet = '0x1111111111111111111111111111111111111111';
  r = await j(`/api/v1/ai/quota?user=${wallet}&alias=anon-guest-2`);
  assert.strictEqual(r.body.freeUsed, 1);
  assert.strictEqual(r.body.freeLeft, 2);
  r = await post('/api/v1/ai/generate', { user: wallet, alias: 'anon-guest-2', idea: 'RSI 跌破 30 做多' });
  assert.strictEqual(r.body.freeUsed, 2);
  assert.strictEqual(r.body.freeLeft, 1);
  r = await j(`/api/v1/ai/quota?user=${wallet}&alias=anon-guest-2`);
  assert.strictEqual(r.body.usedToday, 2);
  console.log('✓ wallet + guest alias: connecting wallet does not reset quota');

  r = await j('/api/v1/ai/quota');
  assert.strictEqual(r.status, 400);
  console.log('ai-quota.test.mjs: all checks passed');
} finally {
  server.kill();
  try { fs.unlinkSync('data/db.ai-quota-test.json'); } catch {}
  try { fs.unlinkSync('data/db.ai-quota-test.json.bak'); } catch {}
}
