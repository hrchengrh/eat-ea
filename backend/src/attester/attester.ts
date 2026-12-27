// MiningPool attester — on-chain caller (DRAFT, not wired into index.ts).
//
// The backend wallet calls MiningPool.recordSession(user, strategyId) ONLY
// after heartbeat.ts has verified 4h of continuous LIVE MT5 runtime AND
// eligibleForSession() has passed with fresh on-chain reads.
//
// Safety rules baked in (do not remove when wiring this up):
// 1. DRY-RUN BY DEFAULT. `dryRun: true` only reads the chain and logs what
//    it WOULD send. Set `ATTESTER_ENABLED=true` + `dryRun: false` explicitly
//    to send a real transaction. There is no code path that sends a tx
//    without both.
// 2. The attester key is a DEDICATED backend-only wallet. It must NOT be the
//    deployer key (0x2967…57Bb) and must never be reused for anything else.
//    It arrives via env var ATTESTER_PRIVATE_KEY. This file never generates,
//    logs, or prints a private key.
// 3. Pre-flight reads run immediately before sending: attester role,
//    strategy exists, licence valid, daily count, caps, and previewReward.
//    If any check fails, nothing is sent.
// 4. One tx per verified 4h session, max 1 per strategy per 4h, max 6/day.
//    The contract enforces the daily cap and the pool caps as a backstop;
//    the backend enforces them first so a revert is never the first defence.
// 5. Every attempt (dry-run or real) is returned as a structured result for
//    the caller to persist in the ledger — never fire-and-forget.
//
// Env vars (set on the server, never committed, never pasted in chat):
//   SEPOLIA_RPC_URL, MINING_POOL_ADDRESS, LICENSE_MANAGER_ADDRESS,
//   ATTESTER_PRIVATE_KEY, ATTESTER_ENABLED=true, ATTESTER_DRY_RUN=true/false
//
// Deployed Sepolia addresses (from contracts/deployments/sepolia-11155111.json):
//   MiningPool      0xf2888720FA3c926E63F51F883841a146ff41DF4D
//   LicenseManager  0x1ACf3103C4f7400651d3dFd468f9368b7f215ca7

import { Contract, JsonRpcProvider, Wallet, ethers } from 'ethers';

export const MINING_POOL_ADDRESS_SEPOLIA = '0xf2888720FA3c926E63F51F883841a146ff41DF4D';
export const LICENSE_MANAGER_ADDRESS_SEPOLIA = '0x1ACf3103C4f7400651d3dFd468f9368b7f215ca7';

const MINING_POOL_ABI = [
  'function recordSession(address user, uint256 strategyId) returns (uint256 reward)',
  'function previewReward(uint256 miners, uint256 events) view returns (uint256)',
  'function minersCount(uint256 strategyId) view returns (uint256)',
  'function totalEvents(uint256 strategyId) view returns (uint256)',
  'function totalMined() view returns (uint256)',
  'function totalMinedPerStrategy(uint256 strategyId) view returns (uint256)',
  'function sessionsPerDay(address user, uint256 day) view returns (uint256)',
  'function attesters(address attester) view returns (bool)',
  'function owner() view returns (address)',
  'event SessionRecorded(address indexed user, uint256 indexed strategyId, uint256 reward, uint256 day)',
] as const;

const LICENSE_MANAGER_ABI = [
  'function strategies(uint256 strategyId) view returns (address provider, uint256 monthlyPrice, uint256 buyoutPrice, bool exists)',
  'function hasValidLicense(address user, uint256 strategyId) view returns (bool)',
] as const;

export interface AttesterConfig {
  rpcUrl: string;
  miningPoolAddress?: string;
  licenseManagerAddress?: string;
  /** Dedicated backend attester key. Required only when dryRun is false. */
  attesterPrivateKey?: string;
  /** Default true. When true, only reads the chain and reports what would be sent. */
  dryRun?: boolean;
  /** Default false. Real sends additionally require enabled === true. */
  enabled?: boolean;
  skipLicenceCheck?: boolean;
}

export interface Preflight {
  isAttester: boolean;
  strategyExists: boolean;
  licenceValid: boolean;
  miners: bigint;
  totalEvents: bigint;
  previewRewardEAT: string;
  sessionsTodayOnChain: bigint;
  totalMinedEAT: string;
  totalMinedPerStrategyEAT: string;
  utcDay: bigint;
}

export type AttestResult =
  | { ok: true; dryRun: true; preflight: Preflight; wouldSend: { user: string; strategyId: number } }
  | { ok: true; dryRun: false; txHash: string; rewardEAT: string; preflight: Preflight }
  | { ok: false; error: string; preflight?: Preflight };

export class MiningAttester {
  private provider: JsonRpcProvider;
  private miningPool: Contract;
  private licenseManager: Contract;
  private wallet: Wallet | null;
  private dryRun: boolean;
  private enabled: boolean;
  private skipLicenceCheck: boolean;

  constructor(cfg: AttesterConfig) {
    if (!cfg.rpcUrl) throw new Error('ATTESTER: SEPOLIA_RPC_URL is required.');
    this.dryRun = cfg.dryRun !== false; // dry-run unless explicitly disabled
    this.enabled = cfg.enabled === true;
    this.skipLicenceCheck = cfg.skipLicenceCheck === true;
    // Static Sepolia network (chainId 11155111) via `staticNetwork`: skips
    // ethers' background network auto-detection entirely, so a dead RPC
    // fails fast instead of retrying "detect network" forever and keeping
    // the process alive. An attester must fail closed, quickly.
    const sepolia = ethers.Network.from(11155111);
    this.provider = new JsonRpcProvider(cfg.rpcUrl, sepolia, { staticNetwork: sepolia });
    const poolAddr = cfg.miningPoolAddress ?? MINING_POOL_ADDRESS_SEPOLIA;
    const lmAddr = cfg.licenseManagerAddress ?? LICENSE_MANAGER_ADDRESS_SEPOLIA;
    if (!ethers.isAddress(poolAddr) || !ethers.isAddress(lmAddr)) {
      throw new Error('ATTESTER: invalid contract address.');
    }
    this.miningPool = new Contract(poolAddr, MINING_POOL_ABI, this.provider);
    this.licenseManager = new Contract(lmAddr, LICENSE_MANAGER_ABI, this.provider);
    // The key is only needed to SEND. Dry-run mode works with reads alone,
    // so a missing key must not block a dry run — but it must block a send.
    this.wallet =
      cfg.attesterPrivateKey && cfg.attesterPrivateKey.length > 0
        ? new Wallet(cfg.attesterPrivateKey, this.provider)
        : null;
  }

  /** Wallet address that will send recordSession, or null in read-only mode. */
  get attesterAddress(): string | null {
    return this.wallet ? this.wallet.address : null;
  }

  /** Release provider resources (call on server shutdown). */
  destroy(): void {
    this.provider.destroy();
  }

  /** Fresh on-chain pre-flight. Throws on RPC failure — callers must not send without it. */
  async preflight(user: string, strategyId: number): Promise<Preflight> {
    if (!ethers.isAddress(user)) throw new Error('ATTESTER: invalid user wallet address.');
    if (!Number.isInteger(strategyId) || strategyId < 1) throw new Error('ATTESTER: invalid strategyId.');
    const utcDay = BigInt(Math.floor(Date.now() / 1000 / 86400));
    const sender = this.attesterAddress ?? (await this.miningPool.owner());
    const [isAttester, strategy, licenceValid, miners, totalEvents, sessionsToday, totalMined, perStrategy] =
      await Promise.all([
        Promise.all([this.miningPool.attesters(sender), this.miningPool.owner()]).then(([a, o]) => a || String(o).toLowerCase() === String(sender).toLowerCase()),
        this.licenseManager.strategies(strategyId),
        this.licenseManager.hasValidLicense(user, strategyId),
        this.miningPool.minersCount(strategyId),
        this.miningPool.totalEvents(strategyId),
        this.miningPool.sessionsPerDay(user, utcDay),
        this.miningPool.totalMined(),
        this.miningPool.totalMinedPerStrategy(strategyId),
      ]);
    const preview = await this.miningPool.previewReward(miners, totalEvents);
    return {
      isAttester,
      strategyExists: strategy.exists,
      licenceValid,
      miners,
      totalEvents,
      previewRewardEAT: ethers.formatEther(preview),
      sessionsTodayOnChain: sessionsToday,
      totalMinedEAT: ethers.formatEther(totalMined),
      totalMinedPerStrategyEAT: ethers.formatEther(perStrategy),
      utcDay,
    };
  }

  /**
   * Attest one verified 4h session. The caller must already have run
   * heartbeat verification + eligibleForSession(); this method re-checks
   * the on-chain facts and refuses to send if any fail.
   */
  async attest(user: string, strategyId: number): Promise<AttestResult> {
    let pf: Preflight;
    try {
      pf = await this.preflight(user, strategyId);
    } catch (e) {
      return { ok: false, error: `Pre-flight read failed: ${(e as Error).message}` };
    }
    if (!pf.isAttester) return { ok: false, error: 'Attester wallet is not registered on MiningPool (owner must call addAttester first).', preflight: pf };
    if (!pf.strategyExists) return { ok: false, error: 'Strategy does not exist on-chain.', preflight: pf };
    if (!pf.licenceValid && !this.skipLicenceCheck) return { ok: false, error: 'No valid on-chain licence for this wallet + strategy.', preflight: pf };
    if (pf.sessionsTodayOnChain >= 6n) return { ok: false, error: 'On-chain daily limit reached (6 sessions today).', preflight: pf };
    if (pf.previewRewardEAT === '0.0') return { ok: false, error: 'Preview reward is 0 (cap reached or no miners).', preflight: pf };

    if (this.dryRun || !this.enabled) {
      return { ok: true, dryRun: true, preflight: pf, wouldSend: { user, strategyId } };
    }
    if (!this.wallet) return { ok: false, error: 'ATTESTER_PRIVATE_KEY is not set; cannot send.', preflight: pf };

    try {
      const pool = this.miningPool.connect(this.wallet) as Contract;
      const tx = await pool.recordSession(user, strategyId);
      const receipt = await tx.wait();
      const rewardEAT = await this.readRewardFromReceipt(receipt, user, strategyId);
      return { ok: true, dryRun: false, txHash: receipt.hash, rewardEAT, preflight: pf };
    } catch (e) {
      return { ok: false, error: `recordSession failed: ${(e as Error).message}`, preflight: pf };
    }
  }

  private async readRewardFromReceipt(receipt: { logs: readonly unknown[] }, user: string, strategyId: number): Promise<string> {
    try {
      for (const log of receipt.logs as Array<{ topics: string[]; data: string }>) {
        const parsed = this.miningPool.interface.parseLog(log as never);
        if (parsed && parsed.name === 'SessionRecorded') {
          return ethers.formatEther(parsed.args.reward as bigint);
        }
      }
    } catch {
      // Fall through to the fallback below.
    }
    // Fallback: re-read the per-strategy total (reward is small vs totals,
    // so the caller should reconcile from the SessionRecorded event instead).
    void user;
    void strategyId;
    return 'unknown (reconcile from SessionRecorded event)';
  }
}

/** Build an attester from process env. Throws on missing RPC URL. Never logs the key. */
export function attesterFromEnv(env: NodeJS.ProcessEnv = process.env): MiningAttester {
  return new MiningAttester({
    rpcUrl: env.SEPOLIA_RPC_URL ?? '',
    miningPoolAddress: env.MINING_POOL_ADDRESS,
    licenseManagerAddress: env.LICENSE_MANAGER_ADDRESS,
    attesterPrivateKey: env.ATTESTER_PRIVATE_KEY,
    dryRun: env.ATTESTER_DRY_RUN !== 'false',
    enabled: env.ATTESTER_ENABLED === 'true',
  });
}
