import { Router } from 'express';
import { z } from 'zod';
import { getDb, saveDb, uid } from '../store';
import { miningReward, validateMiningSession, MINING_PER_STRATEGY_CAP, MINING_POOL_CAP } from '../lib';

export const miningRouter = Router();

const sessionSchema = z.object({
  user: z.string().min(1).max(128),
  strategyId: z.string().min(1).max(80),
  hoursRun: z.number().max(24),
  live: z.boolean(),
});

// POST /api/mining/session — R = 40/sqrt(N miners) * 0.5^floor(events/500)
miningRouter.post('/session', (req, res) => {
  const p = sessionSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues.map(i => i.message).join('; ') });
  const db = getDb();
  // Sessions must reference a real strategy, otherwise anyone could mint
  // rewards against invented strategy ids (each with its own 250k cap).
  if (!db.strategies.some(s => s.id === p.data.strategyId)) {
    return res.status(404).json({ error: 'Strategy not found' });
  }
  const v = validateMiningSession({ ...p.data, existing: db.miningSessions });
  if (!v.ok) return res.status(v.status).json({ error: v.error });
  // N miners = distinct users with a session on this strategy (incl. this one)
  const miners = new Set([...db.miningSessions.filter(s => s.strategyId === p.data.strategyId).map(s => s.user), p.data.user]).size;
  const totalEvents = db.miningSessions.filter(s => s.strategyId === p.data.strategyId).length;
  let reward = miningReward(miners, totalEvents);
  // Per-strategy cap 250,000 EAT
  const strategyPaid = db.miningSessions.filter(s => s.strategyId === p.data.strategyId).reduce((a, s) => a + s.rewardEAT, 0);
  reward = Math.min(reward, Math.max(0, MINING_PER_STRATEGY_CAP - strategyPaid));
  // Pool cap 25,000,000 EAT
  reward = Math.min(reward, Math.max(0, MINING_POOL_CAP - db.miningPoolDistributed));
  const session = { id: uid('min'), ...p.data, rewardEAT: reward, minersAtTime: miners, totalEventsAtTime: totalEvents, createdAt: new Date().toISOString() };
  db.miningSessions.push(session);
  db.miningPoolDistributed += reward;
  db.ledger.push({ id: uid('led'), kind: 'mining_reward', user: p.data.user, strategyId: p.data.strategyId, amountEAT: reward, note: `Mining session ${p.data.hoursRun}h live, miners=${miners}, events=${totalEvents}`, createdAt: session.createdAt });
  saveDb();
  res.status(201).json(session);
});

// GET /api/mining/preview?miners=&events= — must match contract formula
miningRouter.get('/preview', (req, res) => {
  const miners = Number(req.query.miners ?? 1);
  const events = Number(req.query.events ?? 0);
  if (!Number.isInteger(miners) || miners < 1 || miners > 1_000_000 || !Number.isInteger(events) || events < 0 || events > 100_000_000) {
    return res.status(400).json({ error: 'miners >= 1 and events >= 0 required' });
  }
  res.json({ miners, events, rewardEAT: miningReward(miners, events), formula: 'R = 40 / sqrt(N miners) * 0.5^floor(totalEvents/500)', perStrategyCap: MINING_PER_STRATEGY_CAP, poolCap: MINING_POOL_CAP });
});

miningRouter.get('/:user', (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const all = getDb().miningSessions.filter(s => s.user === req.params.user);
  const sessions = all.slice(-limit);
  res.json({ user: req.params.user, sessions, totalRewardEAT: all.reduce((a, s) => a + s.rewardEAT, 0), poolDistributed: getDb().miningPoolDistributed });
});


// POST /api/v1/mining/claim {wallet, strategyId, bindingId?}
// Trust model: reward amount is computed ON-CHAIN by MiningPool
// (40/sqrt(miners) halving), never from the client. Backend only gates
// eligibility: a real catalog strategy with chainId, an MT5 binding for
// this wallet+strategy whose first trade report (startedAt) is >=4h ago,
// one claim per 4h of reported runtime, max 6/day. The attester wallet
// (env ATTESTER_PRIVATE_KEY, testnet deployer/owner for now) sends
// recordSession; without the env the endpoint returns 503, no fake payout.
miningRouter.post('/claim', async (req, res) => {
  const p = z.object({
    wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    strategyId: z.string().min(1).max(80),
    bindingId: z.string().max(80).optional(),
  }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'wallet 與 strategyId 必填' });
  const db = getDb();
  const catalog = (db as any).catalog;
  const strat = catalog?.strategies?.find((s: any) => s.id === p.data.strategyId);
  const chainId = strat?.chainId ?? ({ 'grid-recovery': 7, 'ridge-trend': 8, 'tide-revert': 9, 'dawn-breakout': 10, 'still-defense': 11 } as any)[p.data.strategyId];
  if (!chainId) return res.status(404).json({ error: '策略不存在或未上鏈' });
  const binding = db.mt5Bindings.find(b =>
    (p.data.bindingId ? b.id === p.data.bindingId : true) &&
    b.strategyId === p.data.strategyId &&
    b.user.toLowerCase() === p.data.wallet.toLowerCase());
  if (!binding) return res.status(403).json({ error: '先綁定 MT5 唯讀帳號並跑出第一筆交易，才能領挖礦獎勵' });
  if (!binding.startedAt) return res.status(403).json({ error: '還沒有第一筆交易數據，計時未開始' });
  const runtimeMs = Date.now() - new Date(binding.startedAt).getTime();
  const earnedUnits = Math.floor(runtimeMs / (4 * 3600 * 1000));
  const claims = (db.miningClaims ?? []).filter(c => c.wallet.toLowerCase() === p.data.wallet.toLowerCase() && c.strategyId === p.data.strategyId);
  if (claims.length >= earnedUnits) {
    return res.status(429).json({ error: '還沒跑滿下一個 4 小時', runtimeHours: Math.floor(runtimeMs / 360000) / 10, claimedUnits: claims.length });
  }
  const dayAgo = Date.now() - 86400000;
  if (claims.filter(c => new Date(c.createdAt).getTime() > dayAgo).length >= 6) {
    return res.status(429).json({ error: '今天已領滿 6 次' });
  }
  if (!process.env.ATTESTER_PRIVATE_KEY) {
    return res.status(503).json({ error: '挖礦發獎尚未啟用（後端缺 ATTESTER_PRIVATE_KEY）' });
  }
  try {
    const { MiningAttester } = await import('../attester/attester');
    const attester = new MiningAttester({
      rpcUrl: process.env.SEPOLIA_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com',
      attesterPrivateKey: process.env.ATTESTER_PRIVATE_KEY,
      dryRun: process.env.ATTESTER_DRY_RUN === 'true',
      enabled: true, skipLicenceCheck: true,
    });
    // Licence check inside attest() would block strategy owners mining
    // their own strategy; binding+runtime is the gate here, contract caps
    // are the backstop. Use direct recordSession via attester wallet.
    const result = await (attester as any).attest(p.data.wallet, chainId);
    attester.destroy();
    if (!result.ok) return res.status(502).json({ error: result.error });
    if (result.dryRun) return res.json({ dryRun: true, previewRewardEAT: result.preflight.previewRewardEAT });
    const claim = { id: uid('claim'), wallet: p.data.wallet, strategyId: p.data.strategyId, chainId, bindingId: binding.id, rewardEAT: result.rewardEAT, txHash: result.txHash, createdAt: new Date().toISOString() };
    db.miningClaims = db.miningClaims ?? [];
    db.miningClaims.push(claim);
    db.ledger.push({ id: uid('led'), kind: 'mining_claim', user: p.data.wallet, strategyId: p.data.strategyId, amountEAT: Number(result.rewardEAT) || 0, note: `MiningPool recordSession tx ${result.txHash}`, createdAt: claim.createdAt });
    saveDb();
    res.status(201).json(claim);
  } catch (e: any) {
    res.status(502).json({ error: '發獎交易失敗：' + (e?.message ?? 'unknown') });
  }
});
