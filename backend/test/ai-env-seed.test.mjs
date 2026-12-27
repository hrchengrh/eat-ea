// Env-seeded AI keys: IAI_API_KEYS / IAI_API_KEY are seeded into the pool
// on startup (encrypted, masked, de-duplicated), survive a db wipe
// (Render free-tier restart), and are not duplicated on restart with db.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { ethers } from 'ethers';

const PORT = '4575';
const BASE = `http://127.0.0.1:${PORT}`;
const DB = 'data/db.ai-env-seed-test.json';
const adminWallet = ethers.Wallet.createRandom();
const ENV_KEY_1 = 'sk-fakeenv-cccc3333';
const ENV_KEY_2 = 'sk-fakeenv-dddd4444';
const AI_SECRET = crypto.randomBytes(32).toString('hex');
const JWT = crypto.randomBytes(32).toString('hex');
const wait = ms => new Promise(r => setTimeout(r, ms));

function start() {
  return spawn('node', ['dist/index.js'], {
    env: {
      ...process.env, DATABASE: DB, PORT,
      ADMIN_ADDRESSES: adminWallet.address, JWT_SECRET: JWT,
      AI_SECRET_KEY: AI_SECRET,
      IAI_API_KEYS: `${ENV_KEY_1}, ${ENV_KEY_2}, ${ENV_KEY_1}`,
      IAI_API_KEY: ENV_KEY_2,
    },
    stdio: 'pipe',
  });
}
async function waitUp() {
  for (let i = 0; i < 30; i++) { await wait(300); try { const r = await fetch(`${BASE}/health`); if (r.ok) return; } catch {} }
  throw new Error('server did not start');
}
const j = async (p, o) => { const r = await fetch(BASE + p, o); return { status: r.status, body: await r.json().catch(() => ({})) }; };
async function loginAndList() {
  let r = await j(`/api/v1/admin/nonce?address=${adminWallet.address}`);
  const signature = await adminWallet.signMessage(r.body.message);
  r = await j('/api/v1/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: adminWallet.address, signature }) });
  assert.strictEqual(r.status, 200);
  r = await j('/api/v1/admin/ai-keys', { headers: { Authorization: `Bearer ${r.body.token}` } });
  assert.strictEqual(r.status, 200);
  return r.body.keys;
}
function checkPool(keys, phase) {
  assert.strictEqual(keys.length, 2, `${phase}: expected 2 seeded keys, got ${keys.length}`);
  assert.deepStrictEqual(keys.map(k => k.masked).sort(), ['…3333', '…4444'], `${phase}: masked tails`);
  assert.ok(keys.every(k => k.label === '環境變數'), `${phase}: label`);
  assert.ok(!JSON.stringify(keys).includes(ENV_KEY_1) && !JSON.stringify(keys).includes(ENV_KEY_2), `${phase}: plaintext leaked`);
}

let server;
try {
  try { fs.unlinkSync(DB); } catch {}
  server = start(); await waitUp();
  checkPool(await loginAndList(), 'first boot');
  const raw = fs.readFileSync(DB, 'utf8');
  assert.ok(!raw.includes(ENV_KEY_1) && !raw.includes(ENV_KEY_2), 'plaintext env key in db file');
  console.log('✓ env keys seeded on startup: encrypted, masked, de-duplicated');
  server.kill(); await wait(500);

  // Restart with db intact: no duplicates.
  server = start(); await waitUp();
  checkPool(await loginAndList(), 'restart with db');
  console.log('✓ restart with db intact: no duplicate seeding');
  server.kill(); await wait(500);

  // Render free-tier restart wipes db.json: env keys come back.
  try { fs.unlinkSync(DB); } catch {}
  try { fs.unlinkSync(DB + '.bak'); } catch {}
  server = start(); await waitUp();
  checkPool(await loginAndList(), 'restart after db wipe');
  console.log('✓ restart after db wipe: env keys re-seeded');
  console.log('ai-env-seed.test.mjs: all checks passed');
} finally {
  if (server) server.kill();
  try { fs.unlinkSync(DB); } catch {}
  try { fs.unlinkSync(DB + '.bak'); } catch {}
}
