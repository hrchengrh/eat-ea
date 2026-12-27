import { Mt5Binding, Mt5Deal } from './store';

// Aggregate live MT5 stats across all bindings of one strategy.
// Anonymised: never includes account numbers, users, or passwords.
export function liveStats(bindings: Mt5Binding[]) {
  const deals: Mt5Deal[] = [];
  const equityPoints: { time: string; equity: number }[] = [];
  let accountCount = 0;
  let openPositions = 0;
  let floatingProfit = 0;
  for (const b of bindings) {
    const bd = b.deals || [];
    if (bd.length || b.startedAt) accountCount++;
    deals.push(...bd);
    for (const p of b.equityPoints || []) equityPoints.push({ time: p.time, equity: p.equity });
    openPositions += (b.positions || []).length;
    floatingProfit += (b.positions || []).reduce((a, p) => a + (p.profit || 0), 0);
  }
  deals.sort((a, b) => a.time.localeCompare(b.time));
  equityPoints.sort((a, b) => a.time.localeCompare(b.time));

  const closed = deals.filter(d => d.type !== 'balance');
  const wins = closed.filter(d => d.profit > 0).length;
  const totalProfit = closed.reduce((a, d) => a + d.profit + (d.commission || 0) + (d.swap || 0), 0);

  const monthly: Record<string, number> = {};
  for (const d of closed) {
    const m = d.time.slice(0, 7);
    monthly[m] = (monthly[m] || 0) + d.profit + (d.commission || 0) + (d.swap || 0);
  }

  // Equity curve: prefer reported equity points; fall back to cumulative profit.
  let curve: { time: string; value: number }[];
  if (equityPoints.length >= 2) {
    curve = equityPoints.map(p => ({ time: p.time, value: round2(p.equity) }));
  } else {
    let cum = 0;
    curve = closed.map(d => { cum += d.profit + (d.commission || 0) + (d.swap || 0); return { time: d.time, value: round2(cum) }; });
  }
  if (curve.length > 200) {
    const step = Math.ceil(curve.length / 200);
    curve = curve.filter((_, i) => i % step === 0 || i === curve.length - 1);
  }

  let peak = -Infinity, maxDrawdown = 0, maxDrawdownPct = 0;
  for (const p of curve) {
    if (p.value > peak) peak = p.value;
    const dd = peak - p.value;
    if (dd > maxDrawdown) maxDrawdown = dd;
    if (peak > 0 && (dd / peak) * 100 > maxDrawdownPct) maxDrawdownPct = (dd / peak) * 100;
  }

  return {
    accountCount,
    tradeCount: closed.length,
    totalProfit: round2(totalProfit),
    winRate: closed.length ? round2((wins / closed.length) * 100) : null,
    maxDrawdown: round2(maxDrawdown),
    maxDrawdownPct: round2(maxDrawdownPct),
    monthlyProfit: Object.entries(monthly).sort().map(([month, profit]) => ({ month, profit: round2(profit) })),
    equityCurve: curve,
    openPositions,
    floatingProfit: round2(floatingProfit),
    lastReportAt: bindings.map(b => b.lastReportAt).filter(Boolean).sort().pop() || null,
  };
}

export function dealsCsv(bindings: Mt5Binding[]): string {
  const rows: string[] = ['Time,Ticket,Symbol,Type,Volume,Price,Commission,Swap,Profit'];
  const deals = bindings.flatMap(b => b.deals || []).sort((a, b) => a.time.localeCompare(b.time));
  for (const d of deals) {
    rows.push([d.time, d.ticket, csv(d.symbol), csv(d.type), d.volume, d.price ?? '', d.commission ?? 0, d.swap ?? 0, d.profit].join(','));
  }
  return rows.join('\n') + '\n';
}

const csv = (v: string) => (/[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
const round2 = (n: number) => Math.round(n * 100) / 100;
