import { Router } from 'express';
import { z } from 'zod';
import { getDb, saveDb, uid } from '../store';
import { generateViaKeyPool } from '../ai/keyPool';
import { generateTemplateEA } from '../mql5/templateGenerator';
import { backtestPass, BACKTEST_THRESHOLDS } from '../lib';

export const aiRouter = Router();
export const AI_CREDITS_PER_EAT = 100; // 1 EAT = 100 AI credits
export const EA_GENERATION_COST_CREDITS = 1200; // = 12 EAT
export const LISTING_FEE_EAT = 500;

// POST /api/ai/buy-credits {user, eatAmount} — 1 EAT = 100 AI credits
aiRouter.post('/buy-credits', (req, res) => {
  const p = z.object({ user: z.string().min(1).max(128), eatAmount: z.number().positive().max(1_000_000) }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'user and positive eatAmount required' });
  const db = getDb();
  const credits = p.data.eatAmount * AI_CREDITS_PER_EAT;
  const row = db.aiCredits.find(c => c.user === p.data.user);
  if (row) { row.credits += credits; row.updatedAt = new Date().toISOString(); } else db.aiCredits.push({ user: p.data.user, credits, updatedAt: new Date().toISOString() });
  db.ledger.push({ id: uid('led'), kind: 'ai_credits_buy', user: p.data.user, amountEAT: p.data.eatAmount, note: `Bought ${credits} AI credits`, createdAt: new Date().toISOString() });
  saveDb();
  const bal = db.aiCredits.find(c => c.user === p.data.user)!;
  res.json({ user: p.data.user, creditsBought: credits, balance: bal.credits });
});

// POST /api/v1/ai/generate {user, idea, symbol?, timeframe?, wallet?, paymentTxHash?}
// Pricing (unchanged): 3 free generations per user per Taipei day, then
// 10 EAT each — paid on-chain first and verified via /verify-payment, the
// tx is consumed here exactly once. Legacy AI credits (1200 = 12 EAT) are
// still accepted. Generation itself is proxied to NKUST iAI through the
// admin-managed key pool (src/ai/keyPool.ts); no key ever reaches the
// browser. If the pool is empty/exhausted, a clearly-labelled local
// template is returned instead of pretending the AI ran.
export const AI_FREE_PER_DAY = 3;
const taipeiDay = (ms: number) => Math.floor((ms + 8 * 3600_000) / 86400_000);

// Quota truth lives in eaGenerations. Identity may arrive as wallet address
// with the stable guest id as alias (user generated free as guest, then
// connected a wallet) — count both so connecting never resets the quota.
// Template-fallback generations are stored with free=true like iAI ones,
// so they consume free quota too.
export function aiQuota(db: ReturnType<typeof getDb>, identities: string[]) {
  const ids = new Set(identities.filter(Boolean).map(x => x.toLowerCase()));
  const today = taipeiDay(Date.now());
  const rows = db.eaGenerations.filter(g => ids.has(g.user.toLowerCase()) && taipeiDay(Date.parse(g.createdAt)) === today);
  const freeUsed = rows.filter(g => g.free).length;
  return { freePerDay: AI_FREE_PER_DAY, freeUsed, freeLeft: Math.max(0, AI_FREE_PER_DAY - freeUsed), usedToday: rows.length };
}

// GET /api/v1/ai/quota?user=<wallet-or-guest>&alias=<guest-id>
aiRouter.get('/quota', (req, res) => {
  const p = z.object({ user: z.string().min(1).max(128), alias: z.string().min(1).max(128).optional() }).safeParse(req.query);
  if (!p.success) return res.status(400).json({ error: 'user required' });
  res.json({ user: p.data.user, ...aiQuota(getDb(), [p.data.user, p.data.alias ?? '']) });
});

aiRouter.post('/generate', async (req, res) => {
  const p = z.object({
    user: z.string().min(1).max(128),
    idea: z.string().min(1).max(2000),
    symbol: z.string().trim().regex(/^[A-Za-z0-9._-]{1,20}$/).optional(),
    timeframe: z.string().regex(/^[A-Za-z0-9]{1,8}$/).optional(),
    wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
    alias: z.string().min(1).max(128).optional(),
    paymentTxHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'user and idea required' });
  const { user, idea } = p.data;
  const symbol = (p.data.symbol || 'XAUUSD').toUpperCase();
  const timeframe = (p.data.timeframe || 'M15').toUpperCase();
  const db = getDb();
  db.chainPayments = db.chainPayments ?? [];

  // Decide how this generation is paid for BEFORE calling iAI.
  let free = false;
  let creditsCharged = 0;
  let payment: (typeof db.chainPayments)[number] | undefined;
  if (p.data.paymentTxHash) {
    payment = db.chainPayments.find(c => c.txHash.toLowerCase() === p.data.paymentTxHash!.toLowerCase());
    if (!payment || payment.purpose !== 'ai-generation') {
      return res.status(402).json({ error: '付款尚未驗證，請先完成付款驗證' });
    }
    if (payment.consumedAt) return res.status(409).json({ error: '這筆付款已使用過' });
    if (p.data.wallet && payment.wallet.toLowerCase() !== p.data.wallet.toLowerCase()) {
      return res.status(403).json({ error: '付款錢包與目前錢包不一致' });
    }
  } else {
    const row = db.aiCredits.find(c => c.user === user);
    if (row && row.credits >= EA_GENERATION_COST_CREDITS) {
      row.credits -= EA_GENERATION_COST_CREDITS; // legacy credits, charged first
      creditsCharged = EA_GENERATION_COST_CREDITS;
    } else {
      const q = aiQuota(db, [user, p.data.alias ?? '']);
      if (q.freeLeft <= 0) {
        return res.status(402).json({ error: `今天免費額度用完了（每天 ${AI_FREE_PER_DAY} 次），之後每次 ${AI_GENERATION_PRICE_EAT} EAT，請連接錢包付款。`, ...q });
      }
      free = true;
    }
  }

  let code = ''; let engine: 'iai' | 'template-fallback' = 'template-fallback'; let warning = '';
  const viaPool = await generateViaKeyPool(idea, symbol, timeframe).catch(() => null);
  if (viaPool) {
    code = viaPool.code;
    engine = 'iai';
  } else {
    warning = 'AI 金鑰池目前沒有可用的金鑰（未新增或額度用完），先用本機範本產生草稿。管理員在後台新增金鑰後即可用學校 iAI 生成。';
    code = generateTemplateEA(idea);
  }

  if (payment) payment.consumedAt = new Date().toISOString();
  const gen = { id: uid('ea'), user, idea, symbol, timeframe, engine, code, warning: warning || undefined, creditsCharged, free, paymentTxHash: p.data.paymentTxHash, livePass: false, published: false, createdAt: new Date().toISOString() };
  db.eaGenerations.push(gen);
  db.ledger.push({ id: uid('led'), kind: 'ai_generate', user, amountEAT: 0, note: `EA generation via ${engine}${free ? ' (free quota)' : ''}`, createdAt: gen.createdAt });
  saveDb();
  const q = aiQuota(db, [user, p.data.alias ?? '']);
  const row = db.aiCredits.find(c => c.user === user);
  res.status(201).json({
    eaId: gen.id, engine, warning: warning || undefined, code,
    free, ...q,
    creditsRemaining: row?.credits ?? 0,
  });
});

// POST /api/ai/backtest {eaId} — SIMULATED backtest, pass/fail vs thresholds
aiRouter.post('/backtest', (req, res) => {
  const { eaId } = req.body ?? {};
  if (typeof eaId !== 'string' || !eaId || eaId.length > 80) return res.status(400).json({ error: 'eaId required' });
  const db = getDb();
  const gen = db.eaGenerations.find(g => g.id === eaId);
  if (!gen) return res.status(404).json({ error: 'EA generation not found' });
  // Deterministic pseudo-random metrics from the eaId hash (simulated, not real MT5).
  let h = 0; for (const c of eaId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const metrics = {
    profitFactor: Math.round((1.1 + (h % 100) / 100) * 100) / 100, // 1.10–2.09
    maxDrawdown: Math.round((8 + (h % 200) / 10) * 10) / 10,       // 8.0–27.9%
    winRate: Math.round(38 + (h % 250) / 10),                        // 38–62%
    simulated: true,
  };
  const pass = backtestPass(metrics);
  gen.backtest = { ...metrics, pass };
  saveDb();
  res.json({ eaId, ...metrics, thresholds: BACKTEST_THRESHOLDS, pass });
});

// POST /api/ai/publish {eaId, livePass?} — requires backtest pass + live pass, 500 EAT fee
aiRouter.post('/publish', (req, res) => {
  const p = z.object({ eaId: z.string().min(1).max(80), livePass: z.boolean().optional() }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'eaId required' });
  const db = getDb();
  const gen = db.eaGenerations.find(g => g.id === p.data.eaId);
  if (!gen) return res.status(404).json({ error: 'EA generation not found' });
  if (p.data.livePass) gen.livePass = true;
  if (!gen.backtest?.pass) return res.status(400).json({ error: 'Backtest has not passed (profitFactor>=1.3, maxDrawdown<=20%, winRate>=45%). Run POST /api/ai/backtest first.' });
  if (!gen.livePass) return res.status(400).json({ error: 'Live pass required: set livePass=true once the EA has passed live (demo/live) verification.' });
  if (gen.published) return res.json({ eaId: gen.id, published: true, note: 'Already published.' });
  gen.published = true;
  db.ledger.push({ id: uid('led'), kind: 'ai_publish', user: gen.user, amountEAT: LISTING_FEE_EAT, note: `Listing fee ${LISTING_FEE_EAT} EAT for AI-generated EA ${gen.id}. Platform takes 30% of subsequent licence revenue (provider 60% / platform 30% / staking 10%).`, createdAt: new Date().toISOString() });
  saveDb();
  res.json({ eaId: gen.id, published: true, listingFeeEAT: LISTING_FEE_EAT, note: 'Charged 500 EAT listing fee (recorded in ledger; no on-chain payment is taken by this prototype backend).' });
});

aiRouter.get('/generations/:user', (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const rows = getDb().eaGenerations.filter(g => g.user === req.params.user);
  res.json(rows.slice(-limit));
});
aiRouter.get('/credits/:user', (req, res) => {
  const row = getDb().aiCredits.find(c => c.user === req.params.user);
  res.json({ user: req.params.user, credits: row?.credits ?? 0 });
});


// POST /api/v1/ai/verify-payment {wallet, txHash, amountEAT}
// Verifies an on-chain EAT transfer to the platform wallet on Sepolia:
// receipt success, Transfer log from wallet to platform, amount >= required,
// txHash single-use (stored in chainPayments). Frontend pays first via
// MetaMask, then calls this; generation proceeds only on ok.
export const AI_GENERATION_PRICE_EAT = 10;
export const PLATFORM_WALLET = '0xcfb4c421F2AC29Df1A7F7C40AF9E88343d93E27C';
export const EAT_TOKEN = '0xAdadB8C1F0c6Ece2069c4210EbaeB8Bd7da37106';
aiRouter.post('/verify-payment', async (req, res) => {
  const p = z.object({
    wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
    amountEAT: z.number().positive().max(100000).optional(),
  }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'wallet 與 txHash 必填' });
  const required = p.data.amountEAT ?? AI_GENERATION_PRICE_EAT;
  const db = getDb();
  db.chainPayments = db.chainPayments ?? [];
  if (db.chainPayments.some(c => c.txHash.toLowerCase() === p.data.txHash.toLowerCase())) {
    return res.status(409).json({ error: '這筆付款已使用過' });
  }
  try {
    const { ethers } = await import('ethers');
    const provider = new ethers.JsonRpcProvider(process.env.SEPOLIA_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com', ethers.Network.from(11155111), { staticNetwork: ethers.Network.from(11155111) });
    const receipt = await provider.getTransactionReceipt(p.data.txHash);
    provider.destroy();
    if (!receipt || receipt.status !== 1) return res.status(400).json({ error: '交易不存在或失敗' });
    const transferTopic = ethers.id('Transfer(address,address,uint256)');
    let paid = 0n;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== EAT_TOKEN.toLowerCase()) continue;
      if (log.topics[0] !== transferTopic) continue;
      const from = '0x' + log.topics[1].slice(26);
      const to = '0x' + log.topics[2].slice(26);
      if (from.toLowerCase() === p.data.wallet.toLowerCase() && to.toLowerCase() === PLATFORM_WALLET.toLowerCase()) {
        paid += BigInt(log.data);
      }
    }
    const paidEAT = Number(ethers.formatEther(paid));
    if (paidEAT < required) return res.status(400).json({ error: `付款金額不足：收到 ${paidEAT} EAT，需要 ${required} EAT` });
    db.chainPayments.push({ txHash: p.data.txHash, wallet: p.data.wallet, amountEAT: paidEAT, purpose: 'ai-generation', createdAt: new Date().toISOString() });
    db.ledger.push({ id: uid('led'), kind: 'ai_payment', user: p.data.wallet, amountEAT: paidEAT, note: `AI generation payment tx ${p.data.txHash}`, createdAt: new Date().toISOString() });
    saveDb();
    res.json({ ok: true, paidEAT, txHash: p.data.txHash });
  } catch (e: any) {
    res.status(502).json({ error: '驗證付款失敗：' + (e?.message ?? 'unknown') });
  }
});
