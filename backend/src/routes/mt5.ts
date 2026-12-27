import { Router } from 'express';
import { z } from 'zod';
import crypto from 'crypto';
import { getDb, saveDb, uid, Mt5Binding, Mt5Deal } from '../store';
import { liveStats, dealsCsv } from '../liveStats';

export const mt5Router = Router();

const bindSchema = z.object({
  user: z.string().min(1).max(128),
  accountNumber: z.string().regex(/^\d{4,20}$/, 'accountNumber must be 4-20 digits'),
  broker: z.string().min(1).max(80),
  live: z.boolean().optional().default(false),
  strategyId: z.string().min(1).max(80).optional(),
  principalUSDT: z.number().positive().max(1e9).optional(),
  investorPassword: z.string().min(1).max(128).optional(),
});
const reportSchema = z.object({
  bindingId: z.string().min(1).max(128),
  token: z.string().min(16).max(128),
  trade: z.object({
    ticket: z.union([z.string(), z.number()]).optional(),
    symbol: z.string().max(32).optional(),
    profit: z.number().optional(),
    time: z.string().max(40).optional(),
  }).passthrough().optional(),
  trades: z.array(z.object({}).passthrough()).max(500).optional(),
  deals: z.array(z.object({}).passthrough()).max(1000).optional(),
  positions: z.array(z.object({}).passthrough()).max(500).optional(),
  balance: z.number().optional(),
  equity: z.number().optional(),
});
const MAX_BINDINGS_PER_USER = 10;

function secretKey(): Buffer | null {
  const raw = process.env.MT5_SECRET_KEY;
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const b = Buffer.from(raw, 'base64');
    if (b.length === 32) return b;
  } catch { /* fall through */ }
  return crypto.createHash('sha256').update(raw).digest();
}

function encryptPassword(plain: string) {
  const key = secretKey();
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

const tokenHash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

// Never expose the encrypted password or the report-token hash.
function publicBinding(b: Mt5Binding) {
  const { investorPasswordEnc, reportTokenHash, deals, equityPoints, ...rest } = b as any;
  return { ...rest, hasInvestorPassword: !!investorPasswordEnc };
}

// POST /api/mt5/bind (also /api/v1/mt5/bind)
// Binding does NOT start the clock. status stays 'waiting' until the
// first trade report arrives at POST /api/v1/mt5/report.
mt5Router.post('/bind', (req, res) => {
  const p = bindSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues.map(i => i.message).join('; ') });
  const { user, accountNumber, broker, live, strategyId, principalUSDT, investorPassword } = p.data;
  let enc;
  if (investorPassword) {
    enc = encryptPassword(investorPassword);
    if (!enc) return res.status(503).json({ error: '後端未設定 MT5_SECRET_KEY，無法加密保存唯讀密碼' });
  }
  const db = getDb();
  const mine = db.mt5Bindings.filter(b => b.user === user && b.accountNumber !== accountNumber);
  if (mine.length >= MAX_BINDINGS_PER_USER) {
    return res.status(400).json({ error: `每個使用者最多綁定 ${MAX_BINDINGS_PER_USER} 個 MT5 帳號` });
  }
  const reportToken = crypto.randomBytes(24).toString('hex');
  const binding: Mt5Binding = {
    id: uid('mt5'), user, accountNumber, broker, live, miningEligible: live,
    strategyId, principalUSDT,
    investorPasswordEnc: enc,
    reportTokenHash: tokenHash(reportToken),
    status: 'waiting', startedAt: null, tradeCount: 0, lastReportAt: null,
    createdAt: new Date().toISOString(),
  };
  db.mt5Bindings = db.mt5Bindings.filter(b => !(b.user === user && b.accountNumber === accountNumber));
  db.mt5Bindings.push(binding);
  saveDb();
  res.status(201).json({
    ...publicBinding(binding),
    reportToken, // shown once; the EA uses it to report trades
    reportEndpoint: '/api/v1/mt5/report',
    miningNote: live ? 'Live account — eligible for liquidity mining.' : 'Demo account — NOT eligible for liquidity mining.',
  });
});

// POST /api/v1/mt5/report — EA / reporter sends each trade here.
// Body: { bindingId, token, trade: { ticket, symbol, profit, time }, balance?, equity? }
// or    { bindingId, token, trades: [ {...}, ... ] }
// The first report sets startedAt (clock starts); later reports only
// accumulate tradeCount / lastReportAt and never reset startedAt.
mt5Router.post('/report', (req, res) => {
  const p = reportSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues.map(i => i.message).join('; ') });
  const db = getDb();
  const b = db.mt5Bindings.find(x => x.id === p.data.bindingId);
  if (!b || !b.reportTokenHash) return res.status(404).json({ error: '找不到綁定' });
  const given = Buffer.from(tokenHash(p.data.token));
  const stored = Buffer.from(b.reportTokenHash);
  if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) {
    return res.status(401).json({ error: 'token 不正確' });
  }
  const now = new Date().toISOString();
  const incoming: any[] = p.data.deals || p.data.trades || (p.data.trade ? [p.data.trade] : []);
  b.deals = b.deals || [];
  const seen = new Set(b.deals.map(d => d.ticket));
  let added = 0;
  for (const t of incoming) {
    const ticket = String(t.ticket ?? '');
    if (!ticket || seen.has(ticket)) continue;
    seen.add(ticket);
    const deal: Mt5Deal = {
      ticket,
      symbol: String(t.symbol || '').slice(0, 32),
      type: String(t.type || 'buy').slice(0, 16),
      volume: Number(t.volume) || 0,
      profit: Number(t.profit) || 0,
      commission: Number(t.commission) || 0,
      swap: Number(t.swap) || 0,
      price: t.price !== undefined ? Number(t.price) : undefined,
      time: String(t.time || now).slice(0, 40),
    };
    b.deals.push(deal);
    added++;
  }
  if (b.deals.length > 20000) b.deals = b.deals.slice(-20000);
  if (p.data.positions) {
    b.positions = p.data.positions.map((x: any) => ({
      ticket: String(x.ticket ?? ''), symbol: String(x.symbol || '').slice(0, 32),
      type: String(x.type || 'buy').slice(0, 16), volume: Number(x.volume) || 0,
      profit: Number(x.profit) || 0, priceOpen: x.priceOpen !== undefined ? Number(x.priceOpen) : undefined,
    }));
  }
  if (!b.startedAt && (added > 0 || incoming.length > 0)) { b.startedAt = now; b.status = 'running'; }
  b.tradeCount = b.deals.filter(d => d.type !== 'balance').length;
  b.lastReportAt = now;
  if (p.data.balance !== undefined) b.lastBalance = p.data.balance;
  if (p.data.equity !== undefined) {
    b.lastEquity = p.data.equity;
    b.equityPoints = b.equityPoints || [];
    const last = b.equityPoints[b.equityPoints.length - 1];
    if (!last || Math.abs(last.equity - p.data.equity) > 0.005) {
      b.equityPoints.push({ time: now, equity: p.data.equity, balance: p.data.balance });
      if (b.equityPoints.length > 2000) b.equityPoints = b.equityPoints.slice(-2000);
    }
  }
  saveDb();
  res.json(publicBinding(b));
});

mt5Router.get('/bindings/:user', (req, res) => {
  res.json(getDb().mt5Bindings.filter(b => b.user === req.params.user).map(publicBinding));
});


// Public, anonymised live stats for a strategy page.
mt5Router.get('/:id/live-stats', (req, res) => {
  const bindings = getDb().mt5Bindings.filter(b => b.strategyId === req.params.id);
  res.json({ strategyId: req.params.id, ...liveStats(bindings) });
});

mt5Router.get('/:id/live-report.csv', (req, res) => {
  const bindings = getDb().mt5Bindings.filter(b => b.strategyId === req.params.id);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.id}-live-report.csv"`);
  res.send(dealsCsv(bindings));
});
