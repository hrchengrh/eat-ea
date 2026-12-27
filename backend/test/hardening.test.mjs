// Regression tests for the 2026-12-27 overnight hardening pass.
// Covers: split rounding, PATCH validate-then-apply, catalog validation,
// mining strategy existence, licence overpayment, security headers, 404 JSON.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { ethers } from 'ethers';

const { splitLicenceRevenue } = await import('../dist/lib.js');
for (const amt of [0.01, 0.03, 33.33, 99.99, 123.45, 1000]) {
  const s = splitLicenceRevenue(amt);
  const sum = Math.round((s.provider + s.platform + s.stakingPool) * 100) / 100;
  assert.strictEqual(sum, Math.round(amt * 100) / 100, `split of ${amt} must sum back`);
}
console.log('✓ licence split always sums to amount paid');

const PORT = '4569';
const BASE = `http://127.0.0.1:${PORT}`;
const adminWallet = ethers.Wallet.createRandom();
try { fs.unlinkSync('data/db.hardening-test.json'); } catch {}
const server = spawn('node', ['dist/index.js'], {
  env: {
    ...process.env,
    DATABASE: 'data/db.hardening-test.json',
    PORT,
    ADMIN_ADDRESSES: adminWallet.address,
    JWT_SECRET: 'hardening-test-secret-at-least-32-chars-long',
    CORS_ORIGIN: 'https://hrchengrh.github.io',
  },
  stdio: 'pipe',
});
const wait = ms => new Promise(r => setTimeout(r, ms));
let up = false;
for (let i = 0; i < 30; i++) { await wait(300); try { const r = await fetch(`${BASE}/health`); if (r.ok) { up = true; break; } } catch {} }
assert.ok(up, 'server did not start');
const j = async (p, o) => { const r = await fetch(BASE + p, o); return { status: r.status, headers: r.headers, body: await r.json().catch(() => ({})) }; };
const post = (p, body, token) => j(p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

try {
  // Security headers + JSON 404 + no x-powered-by
  let r = await j('/health');
  assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(r.headers.get('x-frame-options'), 'DENY');
  assert.strictEqual(r.headers.get('x-powered-by'), null);
  r = await j('/api/does-not-exist');
  assert.strictEqual(r.status, 404);
  assert.ok(r.body.error);
  console.log('✓ security headers, JSON 404, x-powered-by removed');

  // Catalog ETag revalidation
  r = await j('/api/v1/catalog');
  const etag = r.headers.get('etag');
  assert.ok(etag);
  const r304 = await fetch(`${BASE}/api/v1/catalog`, { headers: { 'If-None-Match': etag } });
  assert.strictEqual(r304.status, 304);
  console.log('✓ catalog ETag / 304 revalidation');

  // Login, then PATCH with bad plan must NOT half-apply the status change
  r = await j(`/api/v1/admin/nonce?address=${adminWallet.address}`);
  const signature = await adminWallet.signMessage(r.body.message);
  r = await post('/api/v1/admin/login', { address: adminWallet.address, signature });
  const token = r.body.token;
  assert.ok(token);
  r = await j('/api/v1/admin/strategies/grid-recovery', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ status: 'hidden', plans: [{ id: 'no-such-plan', amount: '1' }] }),
  });
  assert.strictEqual(r.status, 400);
  r = await j('/api/v1/catalog');
  assert.ok(r.body.strategies.some(s => s.id === 'grid-recovery'), 'failed PATCH must not hide the strategy');
  console.log('✓ PATCH validate-then-apply (no half-applied status)');

  // Catalog PUT rejects nonsense prices / unknown categories
  r = await j('/api/v1/admin/catalog', { headers: { Authorization: `Bearer ${token}` } });
  const catalog = r.body;
  const broken = JSON.parse(JSON.stringify(catalog));
  broken.strategies[0].plans[0].price.amount = '-50';
  r = await j('/api/v1/admin/catalog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(broken),
  });
  assert.strictEqual(r.status, 400);
  console.log('✓ catalog PUT rejects negative price');

  // Mining against invented strategy id is refused
  r = await post('/api/mining/session', { user: 'u1', strategyId: 'invented-strategy', hoursRun: 4, live: true });
  assert.strictEqual(r.status, 404);
  console.log('✓ mining session requires a real strategy');

  // Licence overpayment: split on list price, excess reported
  r = await post('/api/licenses/buy', { user: 'bob', strategyId: 'strat-gold-trend', months: 1, eatPaid: 200 });
  assert.strictEqual(r.status, 201);
  assert.deepStrictEqual(r.body.split, { provider: 90, platform: 45, stakingPool: 15 });
  assert.strictEqual(r.body.overpaidEAT, 50);
  console.log('✓ licence overpayment reported, split on list price');

  // MT5 binding rejects non-numeric account numbers
  r = await post('/api/mt5/bind', { user: 'bob', accountNumber: 'abc123', broker: 'Exness', live: true });
  assert.strictEqual(r.status, 400);
  console.log('✓ MT5 bind rejects non-numeric account number');

  console.log('hardening.test.mjs: all checks passed');
} finally {
  server.kill();
  try { fs.unlinkSync('data/db.hardening-test.json'); } catch {}
  try { fs.unlinkSync('data/db.hardening-test.json.bak'); } catch {}
}
