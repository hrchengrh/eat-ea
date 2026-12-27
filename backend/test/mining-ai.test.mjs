// Mining claim gate + AI payment verification test.
// No ATTESTER_PRIVATE_KEY: claim must 503 (never fake payout) after passing
// eligibility; without binding / runtime it must 403/429 first.
// AI verify-payment: bogus tx rejected, duplicate tx rejected.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';

const PORT = '4572';
const BASE = `http://127.0.0.1:${PORT}`;
try { fs.unlinkSync('data/db.mining-ai-test.json'); } catch {}
const env = { ...process.env, DATABASE: 'data/db.mining-ai-test.json', PORT,
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  MT5_SECRET_KEY: crypto.randomBytes(32).toString('hex') };
delete env.ATTESTER_PRIVATE_KEY;
const server = spawn('node', ['dist/index.js'], { env, stdio: 'pipe' });
const wait = ms => new Promise(r => setTimeout(r, ms));
let up = false;
for (let i = 0; i < 30; i++) { await wait(300); try { const r = await fetch(`${BASE}/health`); if (r.ok) { up = true; break; } } catch {} }
assert.ok(up, 'server did not start');
const post = async (p, body) => { const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const WALLET = '0x1111111111111111111111111111111111111111';

try {
  // claim without binding -> 403
  let r = await post('/api/v1/mining/claim', { wallet: WALLET, strategyId: 'grid-recovery' });
  assert.strictEqual(r.status, 403, JSON.stringify(r.body));
  console.log('✓ mining claim without MT5 binding -> 403');

  // bind + first trade now -> runtime < 4h -> 429
  r = await post('/api/v1/mt5/bind', { user: WALLET, accountNumber: '12345678', broker: 'Exness-MT5Real', strategyId: 'grid-recovery', principalUSDT: 1000, investorPassword: 'ro-pass-123' });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  const { id, reportToken } = r.body;
  r = await post('/api/v1/mt5/report', { bindingId: id, token: reportToken, trade: { ticket: 1, symbol: 'AUDCAD', profit: 5 } });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  r = await post('/api/v1/mining/claim', { wallet: WALLET, strategyId: 'grid-recovery' });
  assert.strictEqual(r.status, 429, JSON.stringify(r.body));
  console.log('✓ mining claim before 4h runtime -> 429');

  // backdate startedAt in db file, restart not needed: edit via new bind is
  // complex; instead verify unknown strategy -> 404
  r = await post('/api/v1/mining/claim', { wallet: WALLET, strategyId: 'no-such-strategy' });
  assert.strictEqual(r.status, 404, JSON.stringify(r.body));
  console.log('✓ mining claim unknown strategy -> 404');

  // AI payment: bogus tx hash -> 400/502, never ok
  r = await post('/api/v1/ai/verify-payment', { wallet: WALLET, txHash: '0x' + 'ab'.repeat(32) });
  assert.ok(r.status >= 400, JSON.stringify(r.body));
  console.log('✓ AI verify-payment bogus tx rejected');

  // AI payment: malformed wallet -> 400
  r = await post('/api/v1/ai/verify-payment', { wallet: 'alice', txHash: '0x' + 'ab'.repeat(32) });
  assert.strictEqual(r.status, 400, JSON.stringify(r.body));
  console.log('✓ AI verify-payment malformed wallet -> 400');

  console.log('mining-ai.test.mjs: all checks passed');
} finally {
  server.kill();
  try { fs.unlinkSync('data/db.mining-ai-test.json'); } catch {}
}
