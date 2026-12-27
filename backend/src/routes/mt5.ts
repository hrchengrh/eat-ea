import { Router } from 'express';
import { z } from 'zod';
import { getDb, saveDb, uid } from '../store';

export const mt5Router = Router();

const bindSchema = z.object({
  user: z.string().min(1).max(128),
  // MT5 account numbers are numeric; reject anything else early so junk
  // bindings cannot pollute mining eligibility records.
  accountNumber: z.string().regex(/^\d{4,20}$/, 'accountNumber must be 4-20 digits'),
  broker: z.string().min(1).max(80),
  live: z.boolean(),
});
const MAX_BINDINGS_PER_USER = 10;

// POST /api/mt5/bind — mining only if live=true; demo explicitly flagged ineligible
mt5Router.post('/bind', (req, res) => {
  const p = bindSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues.map(i => i.message).join('; ') });
  const { user, accountNumber, broker, live } = p.data;
  const binding = { id: uid('mt5'), user, accountNumber, broker, live, miningEligible: live, createdAt: new Date().toISOString() };
  const db = getDb();
  const mine = db.mt5Bindings.filter(b => b.user === user && b.accountNumber !== accountNumber);
  if (mine.length >= MAX_BINDINGS_PER_USER) {
    return res.status(400).json({ error: `每個使用者最多綁定 ${MAX_BINDINGS_PER_USER} 個 MT5 帳號` });
  }
  db.mt5Bindings = db.mt5Bindings.filter(b => !(b.user === user && b.accountNumber === accountNumber));
  db.mt5Bindings.push(binding);
  saveDb();
  res.status(201).json({ ...binding, miningNote: live ? 'Live account — eligible for liquidity mining.' : 'Demo account — NOT eligible for liquidity mining.' });
});

mt5Router.get('/bindings/:user', (req, res) => {
  res.json(getDb().mt5Bindings.filter(b => b.user === req.params.user));
});
