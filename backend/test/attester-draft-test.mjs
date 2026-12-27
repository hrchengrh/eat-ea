// Draft test for the MiningPool attester (heartbeat verification + chain caller).
// Run: `npm run build && node test/attester-draft-test.mjs`
// No wallet, no RPC, no MT5 terminal, no transaction is used here:
// the attester test only checks fail-closed behaviour against an
// unreachable RPC endpoint. Nothing in this file touches Sepolia.
import assert from 'node:assert';

const { signHeartbeat, verifyHeartbeat, accumulateRuntime, eligibleForSession } =
  await import('../dist/attester/heartbeat.js');
const { MiningAttester, attesterFromEnv } = await import('../dist/attester/attester.js');

const SECRET = 'test-only-secret-never-a-real-key';
const NOW = Math.floor(Date.now() / 1000);

function hb(over = {}) {
  return {
    accountNumber: '12345678',
    server: 'Exness-MT5Real',
    strategyId: '1',
    wallet: '0x1111111111111111111111111111111111111111',
    ts: NOW,
    uptimeSec: 14400,
    live: true,
    nonce: 'n-' + Math.random().toString(36).slice(2),
    ...over,
  };
}

// --- 1. Sign + verify round-trip ---
{
  const p = hb();
  assert.deepStrictEqual(verifyHeartbeat(p, signHeartbeat(p, SECRET), SECRET, new Set(), NOW), { ok: true });
  console.log('✓ heartbeat: valid signature verifies');
}

// --- 2. Tampered payload fails ---
{
  const p = hb();
  const sig = signHeartbeat(p, SECRET);
  const tampered = { ...p, uptimeSec: 999999 };
  assert.strictEqual(verifyHeartbeat(tampered, sig, SECRET, new Set(), NOW).ok, false);
  console.log('✓ heartbeat: tampered uptime rejected');
}

// --- 3. Demo account rejected, even with a valid signature ---
{
  const p = hb({ live: false });
  assert.strictEqual(verifyHeartbeat(p, signHeartbeat(p, SECRET), SECRET, new Set(), NOW).ok, false);
  console.log('✓ heartbeat: demo account rejected');
}

// --- 4. Stale timestamp rejected ---
{
  const p = hb({ ts: NOW - 3600 });
  assert.strictEqual(verifyHeartbeat(p, signHeartbeat(p, SECRET), SECRET, new Set(), NOW).ok, false);
  console.log('✓ heartbeat: stale timestamp (>5 min skew) rejected');
}

// --- 5. Replayed nonce rejected ---
{
  const p = hb();
  const sig = signHeartbeat(p, SECRET);
  assert.strictEqual(verifyHeartbeat(p, sig, SECRET, new Set([p.nonce]), NOW).ok, false);
  console.log('✓ heartbeat: replayed nonce rejected');
}

// --- 6. Runtime accumulation: 49 heartbeats @ 5 min = 4h continuous -> 1 session ---
{
  const base = NOW - 14400;
  const stream = Array.from({ length: 49 }, (_, i) => hb({ ts: base + i * 300, uptimeSec: i * 300, nonce: `run1-${i}` }));
  const r = accumulateRuntime(stream);
  assert.strictEqual(r.completedSessions, 1);
  assert.strictEqual(r.totalContinuousSec, 14400);
  console.log(`✓ runtime: 49 heartbeats / 4h continuous -> ${r.completedSessions} session, ${r.totalContinuousSec}s`);
}

// --- 7. A 15-min gap breaks the run: 4h + gap + 1h -> still only 1 session ---
{
  const base = NOW - 5 * 3600;
  const first = Array.from({ length: 49 }, (_, i) => hb({ ts: base + i * 300, uptimeSec: i * 300, nonce: `g1-${i}` }));
  const second = Array.from({ length: 13 }, (_, i) => hb({ ts: base + 14400 + 900 + i * 300, uptimeSec: 14400 + 900 + i * 300, nonce: `g2-${i}` }));
  const r = accumulateRuntime([...first, ...second]);
  assert.strictEqual(r.completedSessions, 1);
  assert.strictEqual(r.runs, 2);
  console.log(`✓ runtime: 15-min gap splits runs (${r.runs} runs) -> ${r.completedSessions} session`);
}

// --- 8. EA restart (uptime resets) breaks the run ---
{
  const base = NOW - 5 * 3600;
  const first = Array.from({ length: 25 }, (_, i) => hb({ ts: base + i * 300, uptimeSec: i * 300, nonce: `r1-${i}` }));
  const second = Array.from({ length: 25 }, (_, i) => hb({ ts: base + 7200 + i * 300, uptimeSec: i * 300, nonce: `r2-${i}` }));
  const r = accumulateRuntime([...first, ...second]);
  assert.strictEqual(r.completedSessions, 0);
  assert.strictEqual(r.runs, 2);
  console.log(`✓ runtime: uptime reset (EA restart) splits runs -> ${r.completedSessions} sessions`);
}

// --- 9. Two separate 4h runs -> 2 sessions ---
{
  const base = NOW - 9 * 3600;
  const mk = (start, tag) => Array.from({ length: 49 }, (_, i) => hb({ ts: start + i * 300, uptimeSec: i * 300, nonce: `${tag}-${i}` }));
  const r = accumulateRuntime([...mk(base, 'a'), ...mk(base + 14400 + 3600, 'b')]);
  assert.strictEqual(r.completedSessions, 2);
  console.log(`✓ runtime: two 4h runs -> ${r.completedSessions} sessions`);
}

// --- 10. Eligibility gate: each failure mode + the pass case ---
{
  const good = {
    bindingLive: true, licenceValidOnChain: true, strategyExistsOnChain: true,
    sessionsLast4h: 0, sessionsLast24h: 0, sessionsOnChainToday: 0, completedSessions: 1,
  };
  assert.strictEqual(eligibleForSession(good).ok, true);
  assert.strictEqual(eligibleForSession({ ...good, bindingLive: false }).ok, false);
  assert.strictEqual(eligibleForSession({ ...good, licenceValidOnChain: false }).ok, false);
  assert.strictEqual(eligibleForSession({ ...good, strategyExistsOnChain: false }).ok, false);
  assert.strictEqual(eligibleForSession({ ...good, completedSessions: 0 }).ok, false);
  assert.strictEqual(eligibleForSession({ ...good, sessionsLast4h: 1 }).ok, false);
  assert.strictEqual(eligibleForSession({ ...good, sessionsLast24h: 6 }).ok, false);
  assert.strictEqual(eligibleForSession({ ...good, sessionsOnChainToday: 6 }).ok, false);
  console.log('✓ eligibility: pass case + all 7 failure modes');
}

// --- 11. Attester construction: missing RPC throws; no key -> read-only; dry-run default ---
{
  assert.throws(() => new MiningAttester({ rpcUrl: '' }), /SEPOLIA_RPC_URL/);
  const a = new MiningAttester({ rpcUrl: 'https://127.0.0.1:9' });
  assert.strictEqual(a.attesterAddress, null);
  a.destroy();
  console.log('✓ attester: missing RPC throws; no key means read-only (no wallet)');
}

// --- 12. Attester fail-closed: unreachable RPC -> pre-flight fails, nothing sent ---
{
  const a = new MiningAttester({ rpcUrl: 'https://127.0.0.1:9', enabled: true, dryRun: false });
  const r = await a.attest('0x1111111111111111111111111111111111111111', 1);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /Pre-flight read failed/);
  a.destroy();
  console.log('✓ attester: unreachable RPC fails closed, no transaction attempted');
}

// --- 13. attesterFromEnv honours dry-run default ---
{
  const a = attesterFromEnv({ SEPOLIA_RPC_URL: 'https://127.0.0.1:9', ATTESTER_ENABLED: 'true' });
  const r = await a.attest('0x1111111111111111111111111111111111111111', 1);
  assert.strictEqual(r.ok, false); // still fails closed on RPC; dry-run never sends
  a.destroy();
  console.log('✓ attester: env-built instance also fails closed without RPC');
}

console.log('\nAll attester draft tests passed (13 checks, no chain, no wallet, no tx).');
