import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export interface Strategy {
  id: string; name: string; provider: string; symbol: string; timeframe: string;
  totalReturnPct: number; winRate: number; profitFactor: number; maxDrawdown: number;
  monthlyPriceEAT: number; buyoutPriceEAT: number; equityCurve: number[]; description: string;
}
export interface License { id: string; user: string; strategyId: string; type: 'monthly' | 'buyout'; months?: number; eatPaid: number; split: { provider: number; platform: number; stakingPool: number }; createdAt: string; expiresAt: string; }
export interface Mt5Binding {
  id: string; user: string; accountNumber: string; broker: string; live: boolean; miningEligible: boolean; createdAt: string;
  strategyId?: string; principalUSDT?: number;
  investorPasswordEnc?: { iv: string; tag: string; data: string };
  reportTokenHash?: string;
  status?: 'waiting' | 'running'; startedAt?: string | null;
  tradeCount?: number; lastReportAt?: string | null;
  lastBalance?: number; lastEquity?: number;
  deals?: Mt5Deal[]; equityPoints?: { time: string; equity: number; balance?: number }[];
  positions?: { ticket: string; symbol: string; type: string; volume: number; profit: number; priceOpen?: number }[];
}
export interface Mt5Deal {
  ticket: string; symbol: string; type: string; volume: number;
  profit: number; commission?: number; swap?: number; price?: number; time: string;
}
export interface Stake { id: string; user: string; amountEAT: number; createdAt: string; }
export interface MiningSession { id: string; user: string; strategyId: string; hoursRun: number; live: boolean; rewardEAT: number; minersAtTime: number; totalEventsAtTime: number; createdAt: string; }
export interface AiCredit { user: string; credits: number; updatedAt: string; }
export interface ChainPayment { txHash: string; wallet: string; amountEAT: number; purpose: string; createdAt: string; consumedAt?: string; }
export interface AiKey {
  id: string; label: string; masked: string;
  enc: { iv: string; tag: string; data: string };
  model?: string; status: 'active' | 'exhausted' | 'invalid';
  usageCount: number; successCount: number; failCount: number;
  lastUsedAt: string | null; lastError: string | null; createdAt: string;
}
export interface MiningClaim { id: string; wallet: string; strategyId: string; chainId: number; bindingId?: string; rewardEAT?: string; txHash?: string; createdAt: string; }
export interface EaGeneration { id: string; user: string; idea: string; symbol?: string; timeframe?: string; engine: 'iai' | 'template-fallback'; code: string; warning?: string; creditsCharged: number; free?: boolean; paymentTxHash?: string; backtest?: { profitFactor: number; maxDrawdown: number; winRate: number; pass: boolean; simulated: boolean }; livePass?: boolean; published?: boolean; createdAt: string; }
export interface LedgerEntry { id: string; kind: string; user?: string; strategyId?: string; amountEAT: number; split?: { provider: number; platform: number; stakingPool: number }; note: string; createdAt: string; }

export interface Db {
  strategies: Strategy[]; licenses: License[]; mt5Bindings: Mt5Binding[];
  stakes: Stake[]; miningSessions: MiningSession[]; aiCredits: AiCredit[];
  chainPayments?: ChainPayment[]; miningClaims?: MiningClaim[]; aiKeys?: AiKey[];
  eaGenerations: EaGeneration[]; ledger: LedgerEntry[];
  catalog?: any; // v1 frontend catalog, seeded from data/catalog.v1.json, edited via admin API
  miningPoolDistributed: number; // total EAT paid out by mining (pool cap 25,000,000)
  stakingPoolBalance: number;     // EAT accumulated from licence revenue (10% split) — rewards come ONLY from here, no minting
}

const DB_PATH = process.env.DATABASE || path.join(__dirname, '..', 'data', 'db.json');
const resolvedPath = path.isAbsolute(DB_PATH) ? DB_PATH : path.join(process.cwd(), DB_PATH);

function emptyDb(): Db {
  return { strategies: [], licenses: [], mt5Bindings: [], stakes: [], miningSessions: [], aiCredits: [], eaGenerations: [], ledger: [], chainPayments: [], miningClaims: [], aiKeys: [], miningPoolDistributed: 0, stakingPoolBalance: 0 };
}

let db: Db = emptyDb();

function coerceDb(raw: any): Db {
  const base = emptyDb();
  const out: any = { ...base, ...(raw && typeof raw === 'object' ? raw : {}) };
  // A hand-edited or half-written db must not crash every route later.
  for (const key of ['strategies', 'licenses', 'mt5Bindings', 'stakes', 'miningSessions', 'aiCredits', 'eaGenerations', 'ledger', 'chainPayments', 'miningClaims', 'aiKeys'] as const) {
    if (!Array.isArray(out[key])) out[key] = [];
  }
  for (const key of ['miningPoolDistributed', 'stakingPoolBalance'] as const) {
    if (typeof out[key] !== 'number' || !Number.isFinite(out[key]) || out[key] < 0) out[key] = 0;
  }
  return out as Db;
}

export function loadDb(): Db {
  // No main file = fresh start. The .bak is only for a main file that
  // exists but is corrupt — never resurrect deleted data from backup.
  if (!fs.existsSync(resolvedPath)) { db = emptyDb(); return db; }
  try {
    db = coerceDb(JSON.parse(fs.readFileSync(resolvedPath, 'utf8')));
    return db;
  } catch {
    try {
      db = coerceDb(JSON.parse(fs.readFileSync(resolvedPath + '.bak', 'utf8')));
      console.warn('db.json 損壞，已用備份 db.json.bak 還原');
      return db;
    } catch {
      db = emptyDb();
      return db;
    }
  }
}

export function saveDb(): void {
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  // Atomic write: tmp file + rename, so a crash mid-write cannot leave a
  // truncated db.json. Previous good copy is kept as .bak for loadDb().
  const tmp = resolvedPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  if (fs.existsSync(resolvedPath)) fs.copyFileSync(resolvedPath, resolvedPath + '.bak');
  fs.renameSync(tmp, resolvedPath);
}
export function getDb(): Db { return db; }
export function dbPath(): string { return resolvedPath; }
export function uid(prefix: string): string { return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`; }
export function resetDb(): void { db = emptyDb(); saveDb(); }

// Seed is in src/seed.ts; store re-exports it for convenience.
export { seedStrategies } from './seed';
