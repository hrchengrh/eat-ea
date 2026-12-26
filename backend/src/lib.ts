// Pure, testable business rules for the EAT marketplace.
// No I/O here — routes import these so `npm test` can verify the exact numbers.

/** Licence revenue split: provider 60% / platform 30% / staking pool 10%. */
export function splitLicenceRevenue(eatPaid: number) {
  return {
    provider: round2((eatPaid * 60) / 100),
    platform: round2((eatPaid * 30) / 100),
    stakingPool: round2((eatPaid * 10) / 100),
  };
}
export function round2(n: number) { return Math.round(n * 100) / 100; }

/** Licence expiry: monthly rental = months*30 days; buyout = 10 years (effectively permanent). */
export function licenceExpiresAt(start: Date, months?: number, buyout?: boolean): Date {
  if (buyout) return new Date(start.getTime() + 10 * 365 * 24 * 60 * 60 * 1000);
  const m = months && months > 0 ? months : 1;
  return new Date(start.getTime() + m * 30 * 24 * 60 * 60 * 1000);
}
export function isLicenceValid(expiresAt: string | Date, now = new Date()): boolean {
  return new Date(expiresAt).getTime() > now.getTime();
}

/** Mining reward. Must match the on-chain formula exactly:
 *  R = 40 / sqrt(N miners on strategy) * 0.5 ^ floor(totalEvents / 500)
 *  Caps are enforced by the caller (per-strategy 250,000 EAT, pool 25,000,000 EAT). */
export const MINING_BASE_REWARD = 40;
export const MINING_PER_STRATEGY_CAP = 250_000;
export const MINING_POOL_CAP = 25_000_000;
export function miningReward(miners: number, totalEvents: number): number {
  const n = Math.max(1, Math.floor(miners));
  const events = Math.max(0, Math.floor(totalEvents));
  return (MINING_BASE_REWARD / Math.sqrt(n)) * Math.pow(0.5, Math.floor(events / 500));
}

/** Mining session validation (pure, given existing sessions). */
export interface MiningSessionLike { user: string; strategyId: string; live: boolean; createdAt: string; hoursRun: number; }
export function validateMiningSession(args: {
  user: string; strategyId: string; hoursRun: number; live: boolean;
  now?: Date; existing: MiningSessionLike[];
}): { ok: true } | { ok: false; error: string; status: number } {
  const now = args.now ?? new Date();
  if (!args.live) return { ok: false, error: 'Mining requires a LIVE MT5 account. Demo accounts are ineligible.', status: 403 };
  if (args.hoursRun < 4) return { ok: false, error: 'Minimum 4 hours of live running per mining session (1 session per 4h).', status: 400 };
  const fourHoursAgo = now.getTime() - 4 * 60 * 60 * 1000;
  const recentSame = args.existing.find(s => s.user === args.user && s.strategyId === args.strategyId && new Date(s.createdAt).getTime() > fourHoursAgo);
  if (recentSame) return { ok: false, error: 'Only 1 mining session per strategy per 4 hours.', status: 429 };
  const dayAgo = now.getTime() - 24 * 60 * 60 * 1000;
  const todayCount = args.existing.filter(s => s.user === args.user && new Date(s.createdAt).getTime() > dayAgo).length;
  if (todayCount >= 6) return { ok: false, error: 'Maximum 6 mining sessions per user per day.', status: 429 };
  return { ok: true };
}

/** Backtest thresholds for AI-generated EAs. */
export const BACKTEST_THRESHOLDS = { profitFactor: 1.3, maxDrawdown: 20, winRate: 45 };
export function backtestPass(m: { profitFactor: number; maxDrawdown: number; winRate: number }) {
  return m.profitFactor >= BACKTEST_THRESHOLDS.profitFactor
    && m.maxDrawdown <= BACKTEST_THRESHOLDS.maxDrawdown
    && m.winRate >= BACKTEST_THRESHOLDS.winRate;
}
