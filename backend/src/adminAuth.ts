import crypto from 'crypto';
import { ethers } from 'ethers';
import type { Request, Response, NextFunction } from 'express';

// Admin login by wallet signature (EIP-191 personal_sign).
// Flow: GET /api/v1/admin/nonce?address=0x... -> sign the returned message
// in MetaMask -> POST /api/v1/admin/login {address, signature} -> token.
// Only addresses in ADMIN_ADDRESSES (comma separated) can log in.
// The server never sees a private key or seed phrase.

const DEFAULT_ADMIN = '0xcfb4c421F2AC29Df1A7F7C40AF9E88343d93E27C';
const NONCE_TTL_MS = 5 * 60 * 1000;
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

export function adminAddresses(): string[] {
  const raw = process.env.ADMIN_ADDRESSES || DEFAULT_ADMIN;
  // Drop malformed entries instead of silently never matching them.
  return raw.split(',').map(s => s.trim().toLowerCase()).filter(a => /^0x[0-9a-f]{40}$/.test(a));
}

export function isAdminAddress(address: string): boolean {
  return adminAddresses().includes(address.toLowerCase());
}

interface NonceEntry { nonce: string; message: string; expiresAt: number; }
const nonces = new Map<string, NonceEntry>();

const MAX_NONCES = 1000;
function pruneNonces(now: number) {
  for (const [k, v] of nonces) if (v.expiresAt <= now) nonces.delete(k);
}

export function issueNonce(address: string): { message: string; expiresAt: string } {
  pruneNonces(Date.now()); // expired entries must not pile up forever
  if (nonces.size >= MAX_NONCES) throw new Error('登入請求太多，請稍後再試');
  const checksummed = ethers.getAddress(address);
  const nonce = crypto.randomBytes(16).toString('hex');
  const expiresAt = Date.now() + NONCE_TTL_MS;
  const message = [
    'EAT 管理員登入',
    `地址: ${checksummed}`,
    `Nonce: ${nonce}`,
    `到期: ${new Date(expiresAt).toISOString()}`,
    '簽名只用來證明你是這個錢包的主人，不會送出交易，也不會花錢。',
  ].join('\n');
  nonces.set(checksummed.toLowerCase(), { nonce, message, expiresAt });
  return { message, expiresAt: new Date(expiresAt).toISOString() };
}

export function verifyLogin(address: string, signature: string): { ok: true; address: string } | { ok: false; error: string; status: number } {
  let checksummed: string;
  try { checksummed = ethers.getAddress(address); } catch { return { ok: false, error: '地址格式不對', status: 400 }; }
  if (!isAdminAddress(checksummed)) return { ok: false, error: '這個錢包不在管理員白名單', status: 403 };
  const entry = nonces.get(checksummed.toLowerCase());
  if (!entry) return { ok: false, error: '還沒取得 nonce，請先重新登入', status: 400 };
  if (Date.now() > entry.expiresAt) { nonces.delete(checksummed.toLowerCase()); return { ok: false, error: 'nonce 已過期，請重新登入', status: 400 }; }
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return { ok: false, error: '簽名格式不對', status: 400 };
  let recovered: string;
  try { recovered = ethers.verifyMessage(entry.message, signature); }
  catch { return { ok: false, error: '簽名格式不對', status: 400 }; }
  if (recovered.toLowerCase() !== checksummed.toLowerCase()) return { ok: false, error: '簽名和地址對不上', status: 401 };
  nonces.delete(checksummed.toLowerCase()); // one-time use
  return { ok: true, address: checksummed };
}

function secret(): string {
  const s = process.env.JWT_SECRET || '';
  if (s.length < 32) throw new Error('JWT_SECRET 未設定或太短（至少 32 字元），管理員登入停用');
  return s;
}

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');

export function issueToken(address: string): { token: string; expiresAt: string } {
  const exp = Date.now() + TOKEN_TTL_MS;
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    sub: address, role: 'admin',
    iat: Math.floor(Date.now() / 1000), exp: Math.floor(exp / 1000),
    jti: crypto.randomBytes(8).toString('hex'),
  }));
  const sig = crypto.createHmac('sha256', secret()).update(`${header}.${payload}`).digest('base64url');
  return { token: `${header}.${payload}.${sig}`, expiresAt: new Date(exp).toISOString() };
}

export function verifyToken(token: string): { address: string } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  let expected: string;
  try { expected = crypto.createHmac('sha256', secret()).update(`${header}.${payload}`).digest('base64url'); }
  catch { return null; }
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const headerClaims = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
    if (headerClaims.alg !== 'HS256') return null; // never trust alg confusion
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (claims.role !== 'admin' || !claims.sub) return null;
    if (typeof claims.exp !== 'number' || claims.exp * 1000 < Date.now()) return null;
    if (typeof claims.iat === 'number' && claims.iat * 1000 > Date.now() + 60_000) return null;
    if (!isAdminAddress(claims.sub)) return null;
    return { address: claims.sub };
  } catch { return null; }
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const auth = req.header('authorization') || '';
  const token = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '') : '';
  const verified = token ? verifyToken(token) : null;
  if (!verified) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="eat-admin"');
    return res.status(401).json({ error: '需要管理員登入（錢包簽名）' });
  }
  (req as any).adminAddress = verified.address;
  next();
}
