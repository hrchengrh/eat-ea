// MT5 binding test: investor password encrypted + never returned,
// clock starts only on the first trade report, second report keeps startedAt.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';

const PORT = '4571';
const BASE = `http://127.0.0.1:${PORT}`;
try { fs.unlinkSync('data/db.mt5-test.json'); } catch {}
const server = spawn('node', ['dist/index.js'], {
  env: { ...process.env, DATABASE: 'data/db.mt5-test.json', PORT,
    JWT_SECRET: 'test-secret-at-least-32-characters-long!!',
    MT5_SECRET_KEY: crypto.randomBytes(32).toString('hex') },
  stdio: 'pipe',
});
const wait = ms => new Promise(r => setTimeout(r, ms));
let up = false;
for (let i = 0; i < 30; i++) { await wait(300); try { const r = await fetch(`${BASE}/health`); if (r.ok) { up = true; break; } } catch {} }
assert.ok(up, 'server did not start');
const post = async (p, body) => { const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };

try {
  let r = await post('/api/v1/mt5/bind', { user: 'alice', accountNumber: '12345678', broker: 'Exness-MT5Real', strategyId: 'grid-recovery', principalUSDT: 25000, investorPassword: 'readonly-secret-1' });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.status, 'waiting');
  assert.strictEqual(r.body.startedAt, null);
  assert.strictEqual(r.body.tradeCount, 0);
  assert.ok(r.body.reportToken, 'reportToken returned once');
  assert.ok(!JSON.stringify(r.body).includes('readonly-secret-1'), 'password not echoed');
  assert.ok(!('investorPasswordEnc' in r.body) && !('reportTokenHash' in r.body), 'secrets stripped');
  const { id, reportToken } = r.body;
  console.log('✓ bind: waiting, no clock, password never returned');

  // stored db must not contain the plaintext password
  const raw = fs.readFileSync('data/db.mt5-test.json', 'utf8');
  assert.ok(!raw.includes('readonly-secret-1'), 'plaintext password in db');
  console.log('✓ db stores only AES-GCM ciphertext');

  r = await post('/api/v1/mt5/report', { bindingId: id, token: 'wrong-token-wrong-token', trade: { ticket: 1 } });
  assert.strictEqual(r.status, 401);
  console.log('✓ report with wrong token -> 401');

  r = await post('/api/v1/mt5/report', { bindingId: id, token: reportToken, trade: { ticket: 1001, symbol: 'AUDCAD', profit: 12.5 }, balance: 25012.5 });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.status, 'running');
  assert.ok(r.body.startedAt, 'startedAt set on first report');
  assert.strictEqual(r.body.tradeCount, 1);
  const startedAt = r.body.startedAt;
  console.log('✓ first report starts the clock');

  await wait(1100);
  r = await post('/api/v1/mt5/report', { bindingId: id, token: reportToken, trades: [{ ticket: 1002 }, { ticket: 1003 }] });
  assert.strictEqual(r.body.startedAt, startedAt, 'startedAt not reset');
  assert.strictEqual(r.body.tradeCount, 3);
  assert.ok(r.body.lastReportAt >= startedAt);
  console.log('✓ second report accumulates, startedAt unchanged');

  const list = await (await fetch(`${BASE}/api/mt5/bindings/alice`)).json();
  assert.strictEqual(list.length, 1);
  assert.ok(!JSON.stringify(list).includes('readonly-secret-1'));
  assert.strictEqual(list[0].hasInvestorPassword, true);
  console.log('✓ bindings list strips secrets');


  // live stats aggregation: deals deduped by ticket, win rate / monthly / drawdown
  r = await post('/api/v1/mt5/report', { bindingId: id, token: reportToken, equity: 25100, deals: [
    { ticket: 2001, symbol: 'AUDCAD', type: 'buy', volume: 0.04, profit: 100, commission: -1, time: '2026-11-05T10:00:00Z' },
    { ticket: 2002, symbol: 'AUDCAD', type: 'sell', volume: 0.04, profit: -50, time: '2026-11-20T10:00:00Z' },
    { ticket: 2003, symbol: 'AUDCAD', type: 'buy', volume: 0.04, profit: 30, time: '2026-12-03T10:00:00Z' },
    { ticket: 2001, symbol: 'AUDCAD', type: 'buy', volume: 0.04, profit: 100, time: '2026-11-05T10:00:00Z' },
  ], positions: [{ ticket: 3001, symbol: 'AUDCAD', type: 'buy', volume: 0.04, profit: 5 }] });
  assert.strictEqual(r.status, 200);
  const stats = await (await fetch(`${BASE}/api/v1/strategies/grid-recovery/live-stats`)).json();
  assert.strictEqual(stats.accountCount, 1);
  assert.ok(stats.tradeCount >= 3);
  assert.ok(!JSON.stringify(stats).includes('12345678'), 'account number anonymised');
  assert.ok(!JSON.stringify(stats).includes('alice'), 'user anonymised');
  const nov = stats.monthlyProfit.find(m => m.month === '2026-11');
  assert.ok(nov && Math.abs(nov.profit - 49) < 0.01, 'nov profit 49, got ' + JSON.stringify(stats.monthlyProfit));
  assert.ok(stats.winRate > 0 && stats.winRate < 100);
  assert.ok(Array.isArray(stats.equityCurve) && stats.equityCurve.length >= 1);
  assert.strictEqual(stats.openPositions, 1);
  console.log('✓ live-stats aggregation + anonymisation');

  const csvRes = await fetch(`${BASE}/api/v1/strategies/grid-recovery/live-report.csv`);
  const csv = await csvRes.text();
  assert.ok(csv.startsWith('Time,Ticket,Symbol,Type,Volume,Price,Commission,Swap,Profit'));
  assert.ok(csv.includes('2001') && csv.includes('AUDCAD'));
  assert.ok(!csv.includes('12345678'));
  console.log('✓ live-report.csv format');

  console.log('mt5.test.mjs: all checks passed');
} finally {
  server.kill();
  try { fs.unlinkSync('data/db.mt5-test.json'); } catch {}
  try { fs.unlinkSync('data/db.mt5-test.json.bak'); } catch {}
}
