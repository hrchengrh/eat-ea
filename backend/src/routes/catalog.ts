import { Router } from 'express';
import { publicCatalog } from '../catalog';

// GET /api/v1/catalog — public strategy catalog in the v1 shape the
// new frontend consumes (only published strategies).
export const catalogRouter = Router();
catalogRouter.get('/', (_req, res) => { res.json(publicCatalog()); });
