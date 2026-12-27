import crypto from 'crypto';
import { getDb, saveDb, uid, AiKey } from '../store';

// NKUST iAI key pool. Keys are added by the admin in the backend UI only,
// stored AES-256-GCM encrypted, never returned in plaintext and never
// logged. Generation rotates across active keys; a key that hits its
// quota (HTTP 429/402) or is rejected (401/403) is marked and skipped.

function secretKey(): Buffer | null {
  const raw = process.env.AI_SECRET_KEY || process.env.MT5_SECRET_KEY;
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const b = Buffer.from(raw, 'base64');
    if (b.length === 32) return b;
  } catch { /* fall through */ }
  return crypto.createHash('sha256').update(raw).digest();
}

export function encryptAiKey(plain: string) {
  const key = secretKey();
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function decryptAiKey(enc: { iv: string; tag: string; data: string }): string | null {
  const key = secretKey();
  if (!key) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(enc.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export const maskKey = (plain: string) => '…' + plain.slice(-4);

export function publicAiKey(k: AiKey) {
  const { enc, ...rest } = k as any;
  return rest;
}

export function listAiKeys() {
  const db = getDb();
  db.aiKeys = db.aiKeys ?? [];
  return db.aiKeys.map(publicAiKey);
}

export function addAiKey(label: string, plain: string, model?: string): { ok: true; key: any } | { ok: false; status: number; error: string } {
  const enc = encryptAiKey(plain);
  if (!enc) return { ok: false, status: 503, error: '後端未設定 AI_SECRET_KEY（或 MT5_SECRET_KEY），無法加密保存金鑰' };
  const db = getDb();
  db.aiKeys = db.aiKeys ?? [];
  const masked = maskKey(plain);
  if (db.aiKeys.some(k => k.masked === masked && decryptAiKey(k.enc) === plain)) {
    return { ok: false, status: 409, error: '這把金鑰已經在池裡了' };
  }
  const row: AiKey = {
    id: uid('aik'), label, masked, enc, model: model || undefined,
    status: 'active', usageCount: 0, successCount: 0, failCount: 0,
    lastUsedAt: null, lastError: null, createdAt: new Date().toISOString(),
  };
  db.aiKeys.push(row);
  saveDb();
  return { ok: true, key: publicAiKey(row) };
}

// Seed keys from environment variables on startup. Render's free tier
// resets data/db.json on restart/redeploy, wiping keys added in the admin
// UI; keys in IAI_API_KEYS (comma-separated) / IAI_API_KEY (single) are
// re-seeded every boot, encrypted and de-duplicated against the pool.
export function seedEnvAiKeys(): number {
  const raw = [process.env.IAI_API_KEYS || '', process.env.IAI_API_KEY || ''].join(',');
  const plains = [...new Set(raw.split(',').map(s => s.trim()).filter(Boolean))];
  if (plains.length === 0) return 0;
  if (!secretKey()) {
    console.warn(`IAI_API_KEYS 有 ${plains.length} 把金鑰，但未設定 AI_SECRET_KEY（或 MT5_SECRET_KEY），無法加密種入`);
    return 0;
  }
  let seeded = 0;
  for (const plain of plains) {
    const r = addAiKey('環境變數', plain);
    if (r.ok) seeded += 1;
    // 409 = already in pool (restart with db intact): not an error.
  }
  if (seeded > 0) console.log(`AI 金鑰池：已從環境變數種入 ${seeded} 把金鑰`);
  return seeded;
}

export function deleteAiKey(id: string): boolean {
  const db = getDb();
  db.aiKeys = db.aiKeys ?? [];
  const before = db.aiKeys.length;
  db.aiKeys = db.aiKeys.filter(k => k.id !== id);
  if (db.aiKeys.length === before) return false;
  saveDb();
  return true;
}

export function resetAiKey(id: string): boolean {
  const db = getDb();
  const row = (db.aiKeys ?? []).find(k => k.id === id);
  if (!row) return false;
  row.status = 'active';
  row.lastError = null;
  saveDb();
  return true;
}

export interface IaiResult { code: string; model: string; keyLabel: string }

// Try each active key (least-used first) until one succeeds.
// 429/402 -> exhausted, 401/403 -> invalid, other failures count and move on.
export async function generateViaKeyPool(idea: string, symbol: string, timeframe: string): Promise<IaiResult | null> {
  const { AI_EA_SKILL_PROMPT } = await import('./skillPrompt');
  const db = getDb();
  db.aiKeys = db.aiKeys ?? [];
  const base = (process.env.IAI_BASE_URL || 'https://www.iai.nkust.edu.tw/aihub/v1').replace(/\/$/, '');
  const endpoint = base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  const candidates = db.aiKeys
    .filter(k => k.status === 'active')
    .sort((a, b) => a.usageCount - b.usageCount || String(a.lastUsedAt ?? '').localeCompare(String(b.lastUsedAt ?? '')));
  for (const row of candidates) {
    const plain = decryptAiKey(row.enc);
    if (!plain) {
      row.failCount += 1;
      row.lastError = '金鑰解密失敗（後端加密金鑰可能換過）';
      continue;
    }
    const model = row.model || process.env.IAI_MODEL || 'Furen-coder';
    row.usageCount += 1;
    row.lastUsedAt = new Date().toISOString();
    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${plain}` },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: AI_EA_SKILL_PROMPT },
            { role: 'user', content: `交易想法：${idea}\n品種：${symbol}\n週期：${timeframe}` },
          ],
        }),
        signal: AbortSignal.timeout(90_000),
      });
      if (r.status === 429 || r.status === 402) {
        row.status = 'exhausted';
        row.failCount += 1;
        row.lastError = `額度可能用完（HTTP ${r.status}），已自動換下一把`;
        saveDb();
        continue;
      }
      if (r.status === 401 || r.status === 403) {
        row.status = 'invalid';
        row.failCount += 1;
        row.lastError = `金鑰被拒絕（HTTP ${r.status}），已自動換下一把`;
        saveDb();
        continue;
      }
      if (!r.ok) throw new Error(`iAI HTTP ${r.status}`);
      const data: any = await r.json();
      const code = String(data?.choices?.[0]?.message?.content ?? '').slice(0, 200_000);
      if (!code.trim()) throw new Error('iAI 沒有回傳內容');
      row.successCount += 1;
      row.lastError = null;
      saveDb();
      return { code, model, keyLabel: row.label };
    } catch (e: any) {
      row.failCount += 1;
      row.lastError = String(e?.message ?? 'unknown error').slice(0, 200);
      saveDb();
    }
  }
  return null;
}
