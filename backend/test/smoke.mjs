// Smoke test: node-based, no framework. Run via `npm test` (builds first).
// Checks licence split, mining preview values, licence expiry, mining
// rejection for demo and for <4h, plus live HTTP checks against the server.
import assert from 'node:assert';
import { spawn } from 'node:child_process';

process.env.DATABASE = 'data/db.test.json';
process.env.PORT = '4567';
const BASE = 'http://127.0.0.1:4567';

const { miningReward, splitLicenceRevenue, licenceExpiresAt, isLicenceValid, validateMiningSession } = await import('../dist/lib.js');

// --- Pure-function checks ---
// Licence split: 1000 EAT -> provider 600 / platform 300 / staking 100
assert.deepStrictEqual(splitLicenceRevenue(1000), { provider: 600, platform: 300, stakingPool: 100 });
assert.deepStrictEqual(splitLicenceRevenue(120), { provider: 72, platform: 36, stakingPool: 12 });
console.log('✓ licence split 1000 -> 600/300/100; 120 -> 72/36/12');

// Mining preview: (1,0)=40; (10,200)~12.65; (50,1200)~1.41
assert.strictEqual(miningReward(1, 0), 40);
assert.ok(Math.abs(miningReward(10, 200) - 12.65) < 0.01, `got ${miningReward(10, 200)}`);
assert.ok(Math.abs(miningReward(50, 1200) - 1.41) < 0.01, `got ${miningReward(50, 1200)}`);
console.log(`✓ mining preview (1,0)=${miningReward(1,0)} (10,200)=${miningReward(10,200).toFixed(2)} (50,1200)=${miningReward(50,1200).toFixed(2)}`);

// Licence expiry: 1 month = +30d, buyout = +10y, expired licence invalid
const start = new Date('2026-01-01T00:00:00Z');
assert.strictEqual(licenceExpiresAt(start, 1).toISOString(), new Date('2026-01-31T00:00:00Z').toISOString());
assert.strictEqual((licenceExpiresAt(start, undefined, true).getTime() - start.getTime()) / 86400000, 3650);
assert.strictEqual(isLicenceValid(new Date(Date.now() + 86400000)), true);
assert.strictEqual(isLicenceValid(new Date(Date.now() - 1000)), false);
console.log('✓ licence expiry 1mo=+30d, buyout=+10y, validity check');

// Mining rejection: demo and <4h
assert.strictEqual(validateMiningSession({ user: 'u', strategyId: 's', hoursRun: 5, live: false, existing: [] }).ok, false);
assert.strictEqual(validateMiningSession({ user: 'u', strategyId: 's', hoursRun: 3, live: true, existing: [] }).ok, false);
assert.strictEqual(validateMiningSession({ user: 'u', strategyId: 's', hoursRun: 4, live: true, existing: [] }).ok, true);
const recent = [{ user: 'u', strategyId: 's', live: true, createdAt: new Date().toISOString(), hoursRun: 4 }];
assert.strictEqual(validateMiningSession({ user: 'u', strategyId: 's', hoursRun: 4, live: true, existing: recent }).ok, false);
console.log('✓ mining rejection: demo rejected, <4h rejected, 4h live ok, duplicate-in-4h rejected');

// --- Live HTTP checks ---
import fs from 'node:fs';
try { fs.unlinkSync('data/db.test.json'); } catch {}
const server = spawn('node', ['dist/index.js'], { env: { ...process.env, DATABASE: 'data/db.test.json', PORT: '4567' }, stdio: 'pipe' });
const wait = (ms) => new Promise(r => setTimeout(r, ms));
let up = false;
for (let i = 0; i < 30; i++) { await wait(300); try { const r = await fetch(`${BASE}/health`); if (r.ok) { up = true; break; } } catch {} }
assert.ok(up, 'server did not start');
const j = async (p, o) => { const r = await fetch(BASE + p, o); return { status: r.status, body: await r.json().catch(() => ({})) }; };

let r = await j('/api/strategies');
assert.strictEqual(r.status, 200); assert.strictEqual(r.body.length, 6);
assert.strictEqual(r.body[0].totalReturnPct, 97.2); assert.strictEqual(r.body[1].totalReturnPct, 86.4); assert.strictEqual(r.body[2].totalReturnPct, 63.1);
console.log('✓ HTTP GET /api/strategies: 6 strategies, returns 97.2/86.4/63.1');

r = await j('/api/mining/preview?miners=10&events=200');
assert.ok(Math.abs(r.body.rewardEAT - 12.65) < 0.01);
console.log('✓ HTTP GET /api/mining/preview?miners=10&events=200 ~= 12.65');

r = await j('/api/mining/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'demo-user', strategyId: 'strat-gold-trend', hoursRun: 5, live: false }) });
assert.strictEqual(r.status, 403, `demo mining should be 403, got ${r.status}`);
r = await j('/api/mining/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'demo-user', strategyId: 'strat-gold-trend', hoursRun: 2, live: true }) });
assert.strictEqual(r.status, 400, `<4h mining should be 400, got ${r.status}`);
r = await j('/api/mining/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'live-user', strategyId: 'strat-gold-trend', hoursRun: 4, live: true }) });
assert.strictEqual(r.status, 201, `live 4h mining should be 201, got ${r.status} ${JSON.stringify(r.body)}`);
assert.strictEqual(r.body.rewardEAT, 40);
console.log('✓ HTTP mining: demo 403, <4h 400, live 4h 201 reward=40');

r = await j('/api/licenses/buy', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'alice', strategyId: 'strat-gold-trend', months: 1, eatPaid: 150 }) });
assert.strictEqual(r.status, 201); assert.deepStrictEqual(r.body.split, { provider: 90, platform: 45, stakingPool: 15 });
r = await j('/api/license/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'alice', strategy: 'strat-gold-trend' }) });
assert.strictEqual(r.body.valid, true);
console.log('✓ HTTP licence buy 150 -> split 90/45/15, /api/license/check valid=true');

r = await j('/api/ai/buy-credits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'alice', eatAmount: 12 }) });
assert.strictEqual(r.body.balance, 1200);
r = await j('/api/ai/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'alice', idea: 'RSI mean reversion on EURUSD M15' }) });
assert.strictEqual(r.status, 201); assert.strictEqual(r.body.engine, 'template-fallback'); assert.ok(r.body.code.includes('MQL5') || r.body.code.includes('OnTick'));
console.log(`✓ HTTP AI: buy 12 EAT -> 1200 credits, generate charged first, engine=${r.body.engine}`);

server.kill();
try { fs.unlinkSync('data/db.test.json'); } catch {}
console.log('\nAll smoke tests passed.');
