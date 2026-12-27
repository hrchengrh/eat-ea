import { Router } from 'express';
import { issueNonce, verifyLogin, issueToken, requireAdmin, isAdminAddress } from '../adminAuth';
import { getCatalog, setCatalog, validateCatalogShape, catalogUpdatedAt } from '../catalog';
import { getDb, saveDb, uid } from '../store';
import { rateLimit } from '../rateLimit';
import { listAiKeys, addAiKey, deleteAiKey, resetAiKey } from '../ai/keyPool';

export const adminRouter = Router();

function audit(req: any, note: string) {
  const db: any = getDb();
  db.ledger.push({ id: uid('led'), kind: 'admin_action', user: req.adminAddress, amountEAT: 0, note, createdAt: new Date().toISOString() });
  saveDb();
}

// Auth endpoints: strict per-IP limit against signature brute-forcing.
const authLimit = rateLimit({ windowMs: 5 * 60_000, max: 30, name: 'admin-auth' });

// Step 1: get a one-time message to sign.
adminRouter.get('/nonce', authLimit, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const address = String(req.query.address || '');
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return res.status(400).json({ error: 'address 格式不對' });
  if (!isAdminAddress(address)) return res.status(403).json({ error: '這個錢包不在管理員白名單' });
  res.json(issueNonce(address));
});

// Step 2: exchange the MetaMask signature for a 12h admin token.
adminRouter.post('/login', authLimit, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { address, signature } = req.body ?? {};
  if (typeof address !== 'string' || typeof signature !== 'string' || !address || !signature) {
    return res.status(400).json({ error: '需要 address 和 signature' });
  }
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
adminRouter.get('/catalog', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(getCatalog());
});

// Replace the whole catalog (validated shape; ids must stay unique).
adminRouter.put('/catalog', (req, res) => {
  const error = validateCatalogShape(req.body);
  if (error) return res.status(400).json({ error });
  const catalog = setCatalog({ schemaVersion: 1, categories: req.body.categories, strategies: req.body.strategies, modules: req.body.modules });
  audit(req, `管理員整份更新目錄（策略 ${catalog.strategies.length} 支）`);
  res.json({ ok: true, strategies: catalog.strategies.length, updatedAt: catalogUpdatedAt() });
});

// Patch one strategy: status (published/draft/hidden) and/or plan prices.
// Body: { status?, plans?: [{id, amount}] } — amount is an EAT string.
adminRouter.patch('/strategies/:id', (req, res) => {
  const catalog = getCatalog();
  const strategy = catalog.strategies.find((s: any) => s.id === req.params.id);
  if (!strategy) return res.status(404).json({ error: '找不到這支策略' });
  const { status, plans } = req.body ?? {};
  if (status === undefined && plans === undefined) {
    return res.status(400).json({ error: '沒有要修改的欄位（status 或 plans）' });
  }
  // Validate EVERYTHING before mutating: previously status was applied
  // first, so a bad plan price left a half-applied change in memory that
  // the next saveDb() would silently persist.
  if (status !== undefined && !['published', 'draft', 'hidden'].includes(status)) {
    return res.status(400).json({ error: 'status 不正確' });
  }
  const planUpdates: { plan: any; amount: string }[] = [];
  if (plans !== undefined) {
    if (!Array.isArray(plans) || plans.length === 0) return res.status(400).json({ error: 'plans 必須是非空陣列' });
    for (const p of plans) {
      const plan = (strategy.plans || []).find((x: any) => x.id === p?.id);
      if (!plan) return res.status(400).json({ error: `找不到方案 ${p?.id}` });
      if (typeof p.amount !== 'string' || !/^(0|[1-9]\d*)(\.\d{1,8})?$/.test(p.amount) || Number(p.amount) > 10_000_000) {
        return res.status(400).json({ error: `方案 ${p.id} 的 amount 必須是非負數字字串` });
      }
      planUpdates.push({ plan, amount: p.amount });
    }
  }
  if (status !== undefined) strategy.status = status;
  for (const u of planUpdates) u.plan.price = { amount: u.amount, currency: 'EAT' };
  setCatalog(catalog);
  audit(req, `管理員修改策略 ${strategy.id}${status !== undefined ? ` 狀態=${status}` : ''}${planUpdates.length ? ` 價格 ${planUpdates.map(u => `${u.plan.id}=${u.amount}`).join(', ')}` : ''}`);
  res.json({ ok: true, strategy: { id: strategy.id, status: strategy.status, plans: strategy.plans }, updatedAt: catalogUpdatedAt() });
});

// AI key pool (NKUST iAI). Keys are pasted here by the admin only, stored
// AES-256-GCM encrypted, and only ever returned masked.
adminRouter.get('/ai-keys', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ keys: listAiKeys() });
});

adminRouter.post('/ai-keys', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { label, apiKey, model } = req.body ?? {};
  if (typeof label !== 'string' || !label.trim() || label.length > 80) {
    return res.status(400).json({ error: 'label 必填（例如同學名字，方便辨認額度是誰的）' });
  }
  if (typeof apiKey !== 'string' || apiKey.trim().length < 8 || apiKey.length > 512) {
    return res.status(400).json({ error: 'apiKey 格式不對' });
  }
  if (model !== undefined && (typeof model !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(model))) {
    return res.status(400).json({ error: 'model 格式不對' });
  }
  const result = addAiKey(label.trim(), apiKey.trim(), model);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  audit(req, `管理員新增 AI 金鑰「${label.trim()}」（${result.key.masked}）`);
  res.status(201).json({ ok: true, key: result.key });
});

adminRouter.delete('/ai-keys/:id', (req, res) => {
  if (!deleteAiKey(req.params.id)) return res.status(404).json({ error: '找不到這把金鑰' });
  audit(req, `管理員刪除 AI 金鑰 ${req.params.id}`);
  res.json({ ok: true });
});

// Re-enable an exhausted/invalid key (e.g. quota refilled next month).
adminRouter.post('/ai-keys/:id/reset', (req, res) => {
  if (!resetAiKey(req.params.id)) return res.status(404).json({ error: '找不到這把金鑰' });
  audit(req, `管理員重新啟用 AI 金鑰 ${req.params.id}`);
  res.json({ ok: true });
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
    catalogUpdatedAt: catalogUpdatedAt(),
    publishedCount: catalog.strategies.filter((s: any) => s.status === 'published').length,
    draftCount: catalog.strategies.filter((s: any) => s.status === 'draft').length,
    hiddenCount: catalog.strategies.filter((s: any) => s.status === 'hidden').length,
    ledgerEntries: (db.ledger || []).length,
  });
});
