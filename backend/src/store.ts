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

// ---------------------------------------------------------------------------
// PostgreSQL persistence (optional). When DATABASE_URL is set, the whole Db
// document lives in one row of eat_kv (key='db', value jsonb), so admin edits
// (AI key pool, catalog prices, MT5 bindings, live stats) survive restarts
// on hosts with an ephemeral filesystem (Render free tier). Without
// DATABASE_URL the JSON file below is used, unchanged, for local dev/tests.
// ---------------------------------------------------------------------------

export const PG_CREATE_TABLE_SQL =
  'CREATE TABLE IF NOT EXISTS eat_kv (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())';
export const PG_SELECT_SQL = 'SELECT value FROM eat_kv WHERE key = $1';
export const PG_UPSERT_SQL =
  'INSERT INTO eat_kv (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ' +
  'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()';
export const PG_DB_KEY = 'db';

export interface ParsedDatabaseUrl { ssl: boolean; host: string; database: string; }

/** Validate a Postgres connection string. Throws on anything else.
 *  Never include the URL itself in errors/logs — it contains a password. */
export function parseDatabaseUrl(raw: string): ParsedDatabaseUrl {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('DATABASE_URL 不是有效的連線字串'); }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('DATABASE_URL 必須是 postgres:// 或 postgresql:// 開頭');
  }
  if (!url.hostname) throw new Error('DATABASE_URL 缺少主機名稱');
  const database = url.pathname.replace(/^\//, '');
  if (!database) throw new Error('DATABASE_URL 缺少資料庫名稱');
  const sslmode = url.searchParams.get('sslmode');
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
  // Hosted Postgres (Neon/Render/Supabase) requires TLS; local dev usually
  // has none. sslmode=disable is the explicit opt-out.
  const ssl = sslmode === 'disable' ? false : sslmode ? true : !isLocal;
  return { ssl, host: url.hostname, database };
}

interface PgPoolLike {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  end(): Promise<void>;
}

let pgPool: PgPoolLike | null = null;
let pgWriteChain: Promise<void> = Promise.resolve();
let pgSaveTimer: NodeJS.Timeout | null = null;
let pgDirty = false;

export function usingPostgres(): boolean { return pgPool !== null; }

function schedulePgSave(): void {
  pgDirty = true;
  if (pgSaveTimer) return;
  // Debounce bursts (MT5 reports, key-pool usage counters) into one upsert.
  pgSaveTimer = setTimeout(() => { pgSaveTimer = null; void flushDb(); }, 250);
  pgSaveTimer.unref?.();
}

/** Wait until every queued Postgres write has landed. No-op in JSON mode. */
export async function flushDb(): Promise<void> {
  if (!pgPool) return;
  if (pgSaveTimer) { clearTimeout(pgSaveTimer); pgSaveTimer = null; }
  if (!pgDirty) { await pgWriteChain; return; }
  pgDirty = false;
  const pool = pgPool;
  const snapshot = JSON.stringify(db);
  pgWriteChain = pgWriteChain.then(async () => {
    await pool.query(PG_UPSERT_SQL, [PG_DB_KEY, snapshot]);
  }).catch((err) => {
    // Keep serving from memory; the next saveDb() retries with fresh state.
    pgDirty = true;
    console.error('PostgreSQL 寫入失敗（資料先保留在記憶體，下次儲存重試）:', err?.message ?? err);
  });
  await pgWriteChain;
}

/**
 * Startup loader. With DATABASE_URL: connect, create the table, load the
 * stored document; an empty database is seeded from the local JSON file if
 * one exists (one-time migration), otherwise from emptyDb() and the caller
 * seeds strategies/catalog as usual. Without DATABASE_URL: JSON file.
 */
export async function initDb(): Promise<Db> {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) return loadDb();
  const parsed = parseDatabaseUrl(url);
  // Required lazily so JSON-only deployments never load the driver.
  const { Pool } = require('pg') as typeof import('pg');
  const pool = new Pool({
    connectionString: url,
    ssl: parsed.ssl ? { rejectUnauthorized: false } : undefined,
    max: 3,
    connectionTimeoutMillis: 15_000,
  }) as unknown as PgPoolLike;
  return initDbWithPool(pool, `${parsed.host}/${parsed.database}`);
}

/** Shared Postgres startup (also the seam tests use with a fake pool). */
export async function initDbWithPool(pool: PgPoolLike, label = 'postgres'): Promise<Db> {
  pgPool = pool;
  await pgPool.query(PG_CREATE_TABLE_SQL);
  const result = await pgPool.query(PG_SELECT_SQL, [PG_DB_KEY]);
  if (result.rows.length > 0) {
    db = coerceDb(result.rows[0].value);
    console.log(`已從 PostgreSQL 載入資料（${label}）`);
    return db;
  }
  // First boot against an empty database: migrate the JSON file if present.
  db = loadDb();
  pgDirty = true;
  await flushDb();
  console.log(`PostgreSQL 為空，已用現有資料初始化（${label}）`);
  return db;
}

export async function closeDb(): Promise<void> {
  await flushDb();
  if (pgPool) { const pool = pgPool; pgPool = null; await pool.end(); }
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
  if (pgPool) { schedulePgSave(); return; }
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
