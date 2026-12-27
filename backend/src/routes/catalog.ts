import { Router } from 'express';
import crypto from 'crypto';
import { publicCatalog, catalogUpdatedAt } from '../catalog';

// GET /api/v1/catalog — public strategy catalog in the v1 shape the
// new frontend consumes (only published strategies).
// ETag lets browsers/proxies revalidate cheaply; the admin edits prices
// often, so caching is short and always revalidated.
export const catalogRouter = Router();
catalogRouter.get('/', (req, res) => {
  const body = JSON.stringify(publicCatalog());
  const etag = '"' + crypto.createHash('sha256').update(body).digest('hex').slice(0, 32) + '"';
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=30, must-revalidate');
  const updatedAt = catalogUpdatedAt();
  if (updatedAt) res.setHeader('Last-Modified', new Date(updatedAt).toUTCString());
  if (req.header('if-none-match') === etag) return res.status(304).end();
  res.type('application/json').send(body);
});
