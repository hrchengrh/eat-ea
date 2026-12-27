import { Router } from 'express';
import { z } from 'zod';
import { getDb, saveDb, uid } from '../store';
import { AI_EA_SKILL_PROMPT } from '../ai/skillPrompt';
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

// POST /api/ai/generate {user, idea, iaiApiKey?}
// Charges AI credits FIRST (1200), then calls NKUST iAI; fallback = template.
aiRouter.post('/generate', async (req, res) => {
  const p = z.object({ user: z.string().min(1).max(128), idea: z.string().min(1).max(2000), iaiApiKey: z.string().max(512).optional(), model: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional() }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'user and idea required' });
  const { user, idea } = p.data;
  const db = getDb();
  const row = db.aiCredits.find(c => c.user === user);
  if (!row || row.credits < EA_GENERATION_COST_CREDITS) {
    return res.status(402).json({ error: `EA generation costs ${EA_GENERATION_COST_CREDITS} AI credits (12 EAT). Balance: ${row?.credits ?? 0}. Buy credits first via POST /api/ai/buy-credits.` });
  }
  row.credits -= EA_GENERATION_COST_CREDITS; // charge FIRST, before any iAI call

  const iaiKey = p.data.iaiApiKey || process.env.IAI_API_KEY || '';
  const base = (process.env.IAI_BASE_URL || 'https://www.iai.nkust.edu.tw/aihub').replace(/\/$/, '');
  const model = p.data.model || process.env.IAI_MODEL || 'Furen-coder';
  let code = ''; let engine: 'iai' | 'template-fallback' = 'template-fallback'; let warning = '';

  if (iaiKey) {
    try {
      // NOTE: the user's iAI key is sent only as an Authorization header to iAI.
      // It is NEVER logged or stored.
      const r = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${iaiKey}` },
        body: JSON.stringify({ model, messages: [{ role: 'system', content: AI_EA_SKILL_PROMPT }, { role: 'user', content: idea }] }),
        signal: AbortSignal.timeout(60_000), // a hung upstream must not hang the request (credits already charged)
      });
      if (!r.ok) throw new Error(`iAI HTTP ${r.status}`);
      const data: any = await r.json();
      code = String(data?.choices?.[0]?.message?.content ?? '').slice(0, 200_000);
      if (!code.trim()) throw new Error('iAI returned empty content');
      engine = 'iai';
    } catch (e: any) {
      warning = `iAI call failed (${e?.message ?? 'unknown error'}); used clearly-labelled local template fallback instead.`;
      code = generateTemplateEA(idea);
    }
  } else {
    warning = 'No iAI API key supplied (body iaiApiKey or server IAI_API_KEY). Used clearly-labelled local template fallback instead. Paste your own NKUST iAI key to use Furen-coder.';
    code = generateTemplateEA(idea);
  }

  const gen = { id: uid('ea'), user, idea, engine, code, warning: warning || undefined, creditsCharged: EA_GENERATION_COST_CREDITS, livePass: false, published: false, createdAt: new Date().toISOString() };
  db.eaGenerations.push(gen);
  db.ledger.push({ id: uid('led'), kind: 'ai_generate', user, amountEAT: 0, note: `EA generation via ${engine}, charged ${EA_GENERATION_COST_CREDITS} credits`, createdAt: gen.createdAt });
  saveDb();
  res.status(201).json({ eaId: gen.id, engine, warning: warning || undefined, code, creditsRemaining: row.credits });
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
