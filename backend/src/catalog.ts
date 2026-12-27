import fs from 'fs';
import path from 'path';
import { getDb, saveDb } from './store';

// The v1 catalog is the same shape the new frontend consumes
// (categories / strategies / modules). Seed lives in data/catalog.v1.json;
// admin edits are persisted into the JSON db so they survive restarts.
export interface Catalog {
  schemaVersion: number;
  categories: any[];
  strategies: any[];
  modules: any[];
}

function seedCatalog(): Catalog {
  const candidates = [
    path.join(__dirname, '..', 'data', 'catalog.v1.json'),
    path.join(process.cwd(), 'data', 'catalog.v1.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  }
  return { schemaVersion: 1, categories: [], strategies: [], modules: [] };
}

export function getCatalog(): Catalog {
  const db: any = getDb();
  if (!db.catalog) {
    db.catalog = seedCatalog();
    db.catalogUpdatedAt = new Date().toISOString();
    saveDb();
  }
  return db.catalog;
}

export function catalogUpdatedAt(): string | null {
  return (getDb() as any).catalogUpdatedAt ?? null;
}

export function setCatalog(catalog: Catalog): Catalog {
  const db: any = getDb();
  // Clone so later caller-side mutation cannot silently rewrite the db.
  db.catalog = structuredClone(catalog);
  db.catalogUpdatedAt = new Date().toISOString();
  saveDb();
  return db.catalog;
}

/** Public view: only published strategies, same contract the frontend expects. */
export function publicCatalog(): Catalog {
  const c = getCatalog();
  // Deep clone: route handlers / callers must never mutate stored rows
  // through the public view (that bypassed validation and persistence).
  return structuredClone({
    schemaVersion: c.schemaVersion ?? 1,
    categories: c.categories,
    strategies: c.strategies.filter((s: any) => s.status === 'published'),
    modules: c.modules,
  });
}

const AMOUNT_RE = /^(0|[1-9]\d*)(\.\d{1,8})?$/;
const MAX_STRATEGIES = 200;
const MAX_PLANS_PER_STRATEGY = 12;

export function validateCatalogShape(v: any): string | null {
  if (!v || typeof v !== 'object') return 'catalog must be an object';
  if (v.schemaVersion !== undefined && v.schemaVersion !== 1) return 'catalog.schemaVersion must be 1';
  for (const key of ['categories', 'strategies', 'modules']) {
    if (!Array.isArray(v[key])) return `catalog.${key} must be an array`;
    const ids = new Set<string>();
    for (const row of v[key]) {
      if (!row || typeof row.id !== 'string' || !row.id) return `catalog.${key} rows need a string id`;
      if (row.id.length > 80) return `catalog.${key} id too long: ${row.id.slice(0, 40)}`;
      if (ids.has(row.id)) return `duplicate id in catalog.${key}: ${row.id}`;
      ids.add(row.id);
      if (row.sortOrder !== undefined && !Number.isFinite(row.sortOrder)) return `catalog.${key} ${row.id} sortOrder must be a number`;
    }
  }
  if (v.strategies.length > MAX_STRATEGIES) return `too many strategies (max ${MAX_STRATEGIES})`;
  for (const c of v.categories) {
    if (typeof c.name !== 'string' || !c.name.trim() || c.name.length > 60) return `category ${c.id} needs a name (max 60 chars)`;
  }
  const categoryIds = new Set(v.categories.map((c: any) => c.id));
  for (const s of v.strategies) {
    if (!categoryIds.has(s.categoryId)) return `strategy ${s.id} has unknown categoryId ${s.categoryId}`;
    if (!['published', 'draft', 'hidden'].includes(s.status)) return `strategy ${s.id} has invalid status`;
    if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 80) return `strategy ${s.id} needs a name (max 80 chars)`;
    if (s.summary !== undefined && (typeof s.summary !== 'string' || s.summary.length > 2000)) return `strategy ${s.id} summary too long`;
    if (s.symbols !== undefined && (!Array.isArray(s.symbols) || s.symbols.some((x: any) => typeof x !== 'string' || x.length > 20))) {
      return `strategy ${s.id} symbols must be short strings`;
    }
    if (!Array.isArray(s.plans) || s.plans.length === 0) return `strategy ${s.id} needs plans`;
    if (s.plans.length > MAX_PLANS_PER_STRATEGY) return `strategy ${s.id} has too many plans`;
    const planIds = new Set<string>();
    for (const plan of s.plans) {
      if (!plan || typeof plan.id !== 'string' || !plan.id) return `strategy ${s.id} plan needs an id`;
      if (planIds.has(plan.id)) return `strategy ${s.id} duplicate plan id ${plan.id}`;
      planIds.add(plan.id);
      const amount = plan.price?.amount;
      if (typeof amount !== 'string' || !AMOUNT_RE.test(amount)) return `strategy ${s.id} plan ${plan.id} amount must be a non-negative number string`;
      if (Number(amount) > 10_000_000) return `strategy ${s.id} plan ${plan.id} amount is unreasonably large`;
      if (plan.price?.currency !== undefined && plan.price.currency !== 'EAT') return `strategy ${s.id} plan ${plan.id} currency must be EAT`;
      const hasDays = Number.isInteger(plan.durationDays) && plan.durationDays > 0 && plan.durationDays <= 3650;
      const hasTerm = plan.term && ['month', 'year', 'perpetual'].includes(plan.term.unit);
      if (!hasDays && !hasTerm) return `strategy ${s.id} plan ${plan.id} needs durationDays or a valid term`;
    }
  }
  return null;
}
