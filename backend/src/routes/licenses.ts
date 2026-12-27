import { Router } from 'express';
import { z } from 'zod';
import { getDb, saveDb, uid } from '../store';
import { splitLicenceRevenue, licenceExpiresAt, isLicenceValid } from '../lib';

export const licensesRouter = Router();

const buySchema = z.object({
  user: z.string().min(1).max(128),
  strategyId: z.string().min(1).max(80),
  months: z.number().int().min(1).max(12).optional(),
  buyout: z.boolean().optional(),
  eatPaid: z.number().positive().max(10_000_000),
});

// POST /api/licenses/buy — split provider 60% / platform 30% / stakingPool 10%
licensesRouter.post('/buy', (req, res) => {
  const p = buySchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues.map(i => i.message).join('; ') });
  const { user, strategyId, months, buyout, eatPaid } = p.data;
  const strategy = getDb().strategies.find(s => s.id === strategyId);
  if (!strategy) return res.status(404).json({ error: 'Strategy not found' });
  const expected = buyout ? strategy.buyoutPriceEAT : strategy.monthlyPriceEAT * (months ?? 1);
  if (eatPaid < expected) return res.status(400).json({ error: `eatPaid ${eatPaid} below price ${expected} EAT` });
  // Overpayment is not silently kept/split: revenue split is computed on
  // the list price and the excess is reported back as refundable.
  const overpaidEAT = Math.round((eatPaid - expected) * 100) / 100;
  const split = splitLicenceRevenue(expected);
  const now = new Date();
  const lic = {
    id: uid('lic'), user, strategyId, type: (buyout ? 'buyout' : 'monthly') as 'monthly' | 'buyout',
    months: buyout ? undefined : (months ?? 1), eatPaid: expected, split,
    createdAt: now.toISOString(), expiresAt: licenceExpiresAt(now, months, buyout).toISOString(),
  };
  const db = getDb();
  db.licenses.push(lic);
  db.stakingPoolBalance += split.stakingPool; // 10% of licence revenue funds staking rewards — no minting
  db.ledger.push({ id: uid('led'), kind: 'license_buy', user, strategyId, amountEAT: expected, split, note: `Licence ${lic.type} for ${strategy.name}`, createdAt: now.toISOString() });
  saveDb();
  res.status(201).json({ license: lic, split, ...(overpaidEAT > 0 ? { overpaidEAT, note: '多付的 EAT 不計入分潤，應退回買家' } : {}) });
});

// POST /api/license/check — the endpoint the MT5 EA / backend licence check calls
licensesRouter.post('/check', (req, res) => {
  const { user, strategy } = req.body ?? {};
  if (typeof user !== 'string' || !user || user.length > 128 || !strategy) {
    return res.status(400).json({ error: 'user and strategy required' });
  }
  const strategyId = typeof strategy === 'string' ? strategy : strategy.id;
  if (typeof strategyId !== 'string' || !strategyId) return res.status(400).json({ error: 'strategy id required' });
  const lic = getDb().licenses
    .filter(l => l.user === user && (l.strategyId === strategyId || l.strategyId === strategy))
    .sort((a, b) => new Date(b.expiresAt).getTime() - new Date(a.expiresAt).getTime())[0];
  if (!lic) return res.json({ valid: false, expiresAt: null });
  res.json({ valid: isLicenceValid(lic.expiresAt), expiresAt: lic.expiresAt, licenseId: lic.id, type: lic.type });
});

licensesRouter.get('/:user', (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const rows = getDb().licenses.filter(l => l.user === req.params.user)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  res.json(rows.slice(0, limit));
});
