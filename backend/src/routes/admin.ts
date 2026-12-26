import { Router } from 'express';
import { issueNonce, verifyLogin, issueToken, requireAdmin, isAdminAddress } from '../adminAuth';
import { getCatalog, setCatalog, validateCatalogShape } from '../catalog';
import { getDb } from '../store';

export const adminRouter = Router();

// Step 1: get a one-time message to sign.
adminRouter.get('/nonce', (req, res) => {
  const address = String(req.query.address || '');
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return res.status(400).json({ error: 'address 格式不對' });
  if (!isAdminAddress(address)) return res.status(403).json({ error: '這個錢包不在管理員白名單' });
  res.json(issueNonce(address));
});

// Step 2: exchange the MetaMask signature for a 12h admin token.
adminRouter.post('/login', (req, res) => {
  const { address, signature } = req.body ?? {};
  if (!address || !signature) return res.status(400).json({ error: '需要 address 和 signature' });
  const result = verifyLogin(String(address), String(signature));
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  try {
    const { token, expiresAt } = issueToken(result.address);
    res.json({ ok: true, address: result.address, token, expiresAt });
  } catch (e: any) {
    res.status(503).json({ error: e?.message ?? '管理員登入停用' });
  }
});

// Everything below requires the admin token.
adminRouter.use(requireAdmin);

adminRouter.get('/me', (req, res) => {
  res.json({ ok: true, address: (req as any).adminAddress, role: 'admin' });
});

// Full catalog including draft/hidden strategies.
adminRouter.get('/catalog', (_req, res) => { res.json(getCatalog()); });

// Replace the whole catalog (validated shape; ids must stay unique).
adminRouter.put('/catalog', (req, res) => {
  const error = validateCatalogShape(req.body);
  if (error) return res.status(400).json({ error });
  const catalog = setCatalog({ schemaVersion: 1, categories: req.body.categories, strategies: req.body.strategies, modules: req.body.modules });
  res.json({ ok: true, strategies: catalog.strategies.length });
});

// Patch one strategy: status (published/draft/hidden) and/or plan prices.
// Body: { status?, plans?: [{id, amount}] } — amount is an EAT string.
adminRouter.patch('/strategies/:id', (req, res) => {
  const catalog = getCatalog();
  const strategy = catalog.strategies.find((s: any) => s.id === req.params.id);
  if (!strategy) return res.status(404).json({ error: '找不到這支策略' });
  const { status, plans } = req.body ?? {};
  if (status !== undefined) {
    if (!['published', 'draft', 'hidden'].includes(status)) return res.status(400).json({ error: 'status 不正確' });
    strategy.status = status;
  }
  if (plans !== undefined) {
    if (!Array.isArray(plans)) return res.status(400).json({ error: 'plans 必須是陣列' });
    for (const p of plans) {
      const plan = (strategy.plans || []).find((x: any) => x.id === p?.id);
      if (!plan) return res.status(400).json({ error: `找不到方案 ${p?.id}` });
      if (typeof p.amount !== 'string' || !/^(0|[1-9]\d*)(\.\d+)?$/.test(p.amount)) {
        return res.status(400).json({ error: `方案 ${p.id} 的 amount 必須是非負數字字串` });
      }
      plan.price = { amount: p.amount, currency: 'EAT' };
    }
  }
  setCatalog(catalog);
  res.json({ ok: true, strategy: { id: strategy.id, status: strategy.status, plans: strategy.plans } });
});

// Overview numbers for the admin panel.
adminRouter.get('/overview', (_req, res) => {
  const db: any = getDb();
  const catalog = getCatalog();
  res.json({
    ok: true,
    strategies: catalog.strategies.map((s: any) => ({ id: s.id, name: s.name, status: s.status })),
    licenses: (db.licenses || []).length,
    mt5Bindings: (db.mt5Bindings || []).length,
    stakes: (db.stakes || []).length,
    miningSessions: (db.miningSessions || []).length,
    stakingPoolBalance: db.stakingPoolBalance ?? 0,
    miningPoolDistributed: db.miningPoolDistributed ?? 0,
  });
});
