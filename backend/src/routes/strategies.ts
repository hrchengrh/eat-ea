import { Router } from 'express';
import { getDb } from '../store';

export const strategiesRouter = Router();
strategiesRouter.get('/', (_req, res) => { res.setHeader('Cache-Control', 'public, max-age=60'); res.json(getDb().strategies); });
strategiesRouter.get('/:id', (req, res) => {
  const s = getDb().strategies.find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'Strategy not found' });
  res.json(s);
});
