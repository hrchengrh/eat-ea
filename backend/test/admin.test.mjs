// Admin signature-login + catalog API test.
// Spawns the built server with a throwaway db and a random test wallet as
// the only admin, then walks the real flow: nonce -> sign -> login ->
// patch strategy -> public catalog reflects it. Non-admins must be rejected.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { ethers } from 'ethers';

const PORT = '4568';
const BASE = `http://127.0.0.1:${PORT}`;
const adminWallet = ethers.Wallet.createRandom();
const stranger = ethers.Wallet.createRandom();

try { fs.unlinkSync('data/db.admin-test.json'); } catch {}
const server = spawn('node', ['dist/index.js'], {
  env: {
    ...process.env,
    DATABASE: 'data/db.admin-test.json',
    PORT,
    ADMIN_ADDRESSES: adminWallet.address,
    JWT_SECRET: 'admin-test-secret-at-least-16-chars',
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
  // Public catalog: v1 shape, grid-recovery first, published only
  let r = await j('/api/v1/catalog');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.schemaVersion, 1);
  assert.strictEqual(r.body.strategies[0].id, 'grid-recovery');
  assert.ok(r.body.strategies.every(s => s.status === 'published'));
  console.log('✓ GET /api/v1/catalog: v1 shape, grid-recovery first, published only');

  // Admin endpoints reject anonymous callers
  r = await j('/api/v1/admin/overview');
  assert.strictEqual(r.status, 401);
  console.log('✓ admin overview without token -> 401');

  // Non-admin wallet cannot even get a nonce
  r = await j(`/api/v1/admin/nonce?address=${stranger.address}`);
  assert.strictEqual(r.status, 403);
  console.log('✓ non-admin nonce request -> 403');

  // Real login: nonce -> sign -> token
  r = await j(`/api/v1/admin/nonce?address=${adminWallet.address}`);
  assert.strictEqual(r.status, 200);
  const signature = await adminWallet.signMessage(r.body.message);
  r = await post('/api/v1/admin/login', { address: adminWallet.address, signature });
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.token);
  const token = r.body.token;
  console.log('✓ wallet signature login issued admin token');

  // Nonce is one-time: replaying the same signature fails
  r = await post('/api/v1/admin/login', { address: adminWallet.address, signature });
  assert.strictEqual(r.status, 400);
  console.log('✓ signature replay rejected');

  // Wrong signer for the admin address fails
  r = await j(`/api/v1/admin/nonce?address=${adminWallet.address}`);
  const badSig = await stranger.signMessage(r.body.message);
  r = await post('/api/v1/admin/login', { address: adminWallet.address, signature: badSig });
  assert.strictEqual(r.status, 401);
  console.log('✓ signature from wrong wallet -> 401');

  // Patch price + hide, public catalog must reflect both
  r = await j('/api/v1/admin/strategies/grid-recovery', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ plans: [{ id: 'grid-recovery-30d', amount: '250' }] }),
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.strategy.plans.find(p => p.id === 'grid-recovery-30d').price.amount, '250');
  r = await j('/api/v1/catalog');
  assert.strictEqual(r.body.strategies[0].plans.find(p => p.id === 'grid-recovery-30d').price.amount, '250');
  console.log('✓ admin price patch reflected in public catalog');

  r = await j('/api/v1/admin/strategies/grid-recovery', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ status: 'hidden' }),
  });
  assert.strictEqual(r.status, 200);
  r = await j('/api/v1/catalog');
  assert.ok(!r.body.strategies.some(s => s.id === 'grid-recovery'));
  console.log('✓ hidden strategy disappears from public catalog');

  // Restore for the next run / real db parity
  r = await j('/api/v1/admin/strategies/grid-recovery', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ status: 'published', plans: [{ id: 'grid-recovery-30d', amount: '200' }] }),
  });
  assert.strictEqual(r.status, 200);

  r = await j('/api/v1/admin/overview', { headers: { Authorization: `Bearer ${token}` } });
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.strategies.some(s => s.id === 'grid-recovery'));
  console.log('✓ admin overview with token');

  console.log('admin.test.mjs: all checks passed');
} finally {
  server.kill();
  try { fs.unlinkSync('data/db.admin-test.json'); } catch {}
}
