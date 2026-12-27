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
