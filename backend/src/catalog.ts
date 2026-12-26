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
    saveDb();
  }
  return db.catalog;
}

export function setCatalog(catalog: Catalog): Catalog {
  const db: any = getDb();
  db.catalog = catalog;
  saveDb();
  return db.catalog;
}

/** Public view: only published strategies, same contract the frontend expects. */
export function publicCatalog(): Catalog {
  const c = getCatalog();
  return {
    schemaVersion: c.schemaVersion ?? 1,
    categories: c.categories,
    strategies: c.strategies.filter((s: any) => s.status === 'published'),
    modules: c.modules,
  };
}

export function validateCatalogShape(v: any): string | null {
  if (!v || typeof v !== 'object') return 'catalog must be an object';
  for (const key of ['categories', 'strategies', 'modules']) {
    if (!Array.isArray(v[key])) return `catalog.${key} must be an array`;
    const ids = new Set<string>();
    for (const row of v[key]) {
      if (!row || typeof row.id !== 'string' || !row.id) return `catalog.${key} rows need a string id`;
      if (ids.has(row.id)) return `duplicate id in catalog.${key}: ${row.id}`;
      ids.add(row.id);
    }
  }
  const categoryIds = new Set(v.categories.map((c: any) => c.id));
  for (const s of v.strategies) {
    if (!categoryIds.has(s.categoryId)) return `strategy ${s.id} has unknown categoryId ${s.categoryId}`;
    if (!['published', 'draft', 'hidden'].includes(s.status)) return `strategy ${s.id} has invalid status`;
    if (!Array.isArray(s.plans) || s.plans.length === 0) return `strategy ${s.id} needs plans`;
  }
  return null;
}
