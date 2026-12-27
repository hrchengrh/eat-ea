import { Router } from 'express';
import { z } from 'zod';
import { getDb, saveDb, uid } from '../store';

// Staking rewards come ONLY from the accumulated licence-revenue pool
// (10% of every licence sale, see licenses.ts). NO minting: rewards are
// pro-rata shares of that pool, and can never exceed the pool balance.
export const stakingRouter = Router();

const amtSchema = z.object({ user: z.string().min(1).max(128), amountEAT: z.number().positive().max(100_000_000) });

stakingRouter.post('/stake', (req, res) => {
  const p = amtSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'user and positive amountEAT required' });
  const stake = { id: uid('stk'), user: p.data.user, amountEAT: p.data.amountEAT, createdAt: new Date().toISOString() };
  const db = getDb(); db.stakes.push(stake); saveDb();
  res.status(201).json(stake);
});

stakingRouter.post('/unstake', (req, res) => {
  const p = amtSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'user and positive amountEAT required' });
  const db = getDb();
  const userStakes = db.stakes.filter(s => s.user === p.data.user);
  const total = userStakes.reduce((a, s) => a + s.amountEAT, 0);
  if (p.data.amountEAT > total) return res.status(400).json({ error: `Cannot unstake ${p.data.amountEAT}; staked total is ${total}` });
  // Remove oldest first
  let remaining = p.data.amountEAT;
  for (const s of userStakes) {
    if (remaining <= 0) break;
    if (s.amountEAT <= remaining) { remaining -= s.amountEAT; db.stakes = db.stakes.filter(x => x.id !== s.id); }
    else { s.amountEAT -= remaining; remaining = 0; }
  }
  saveDb();
  res.json({ user: p.data.user, unstaked: p.data.amountEAT, remainingStaked: total - p.data.amountEAT });
});

stakingRouter.post('/claim', (req, res) => {
  const { user } = req.body ?? {};
  if (typeof user !== 'string' || !user || user.length > 128) return res.status(400).json({ error: 'user required' });
  const db = getDb();
  const totalStaked = db.stakes.reduce((a, s) => a + s.amountEAT, 0);
  const userStaked = db.stakes.filter(s => s.user === user).reduce((a, s) => a + s.amountEAT, 0);
  if (!userStaked || !totalStaked) return res.json({ user, rewardEAT: 0, note: 'No stake / no pool.' });
  // Pro-rata share of the staking pool, capped at the pool balance (no minting).
  const reward = Math.round(Math.min(db.stakingPoolBalance, (db.stakingPoolBalance * userStaked) / totalStaked) * 100) / 100;
  // Claiming pays out the user's share of the pool accumulated so far; for this
  // prototype the pool is not drained to zero on a single claim — we pay a
  // pro-rata share and record it. To keep accounting honest, deduct it.
  db.stakingPoolBalance = Math.max(0, db.stakingPoolBalance - reward);
  db.ledger.push({ id: uid('led'), kind: 'staking_claim', user, amountEAT: reward, note: `Staking claim (pro-rata, from licence-revenue pool, no minting)`, createdAt: new Date().toISOString() });
  saveDb();
  res.json({ user, rewardEAT: reward, staked: userStaked, poolRemaining: db.stakingPoolBalance });
});

stakingRouter.get('/:user', (req, res) => {
  const db = getDb();
  const stakes = db.stakes.filter(s => s.user === req.params.user);
  const totalStaked = db.stakes.reduce((a, s) => a + s.amountEAT, 0);
  const userStaked = stakes.reduce((a, s) => a + s.amountEAT, 0);
  const pendingReward = totalStaked > 0 ? Math.round(((db.stakingPoolBalance * userStaked) / totalStaked) * 100) / 100 : 0;
  res.json({ user: req.params.user, stakes, staked: userStaked, totalStaked, stakingPoolBalance: db.stakingPoolBalance, pendingRewardEAT: pendingReward, note: 'Rewards only from licence-revenue pool; no minting.' });
});
