import './env';
import express from 'express';
import cors from 'cors';
import { loadDb, getDb, saveDb, seedStrategies } from './store';
import { strategiesRouter } from './routes/strategies';
import { licensesRouter } from './routes/licenses';
import { mt5Router } from './routes/mt5';
import { stakingRouter } from './routes/staking';
import { miningRouter } from './routes/mining';
import { aiRouter } from './routes/ai';
import { catalogRouter } from './routes/catalog';
import { adminRouter } from './routes/admin';

const app = express();
const corsOrigin = process.env.CORS_ORIGIN;
app.use(cors(corsOrigin ? { origin: corsOrigin.split(',').map(s => s.trim()) } : undefined));
app.use(express.json({ limit: '5mb' }));

loadDb();
if (getDb().strategies.length === 0) { getDb().strategies = seedStrategies(); saveDb(); }

app.get('/health', (_req, res) => res.json({ ok: true, service: 'ea-platform-backend', time: new Date().toISOString() }));
app.get('/', (_req, res) => res.json({ ok: true, service: 'ea-platform-backend', endpoints: ['/api/strategies', '/api/licenses/buy', '/api/license/check', '/api/licenses/:user', '/api/mt5/bind', '/api/mt5/bindings/:user', '/api/staking/stake|unstake|claim', '/api/staking/:user', '/api/mining/session', '/api/mining/preview', '/api/mining/:user', '/api/ai/buy-credits', '/api/ai/generate', '/api/ai/backtest', '/api/ai/publish'] }));

app.use('/api/strategies', strategiesRouter);
app.use('/api/licenses', licensesRouter);
app.use('/api/license', licensesRouter); // /api/license/check shares the router
app.use('/api/mt5', mt5Router);
app.use('/api/staking', stakingRouter);
app.use('/api/mining', miningRouter);
app.use('/api/ai', aiRouter);
app.use('/api/v1/catalog', catalogRouter);
app.use('/api/v1/admin', adminRouter);

// Error handler (must be last)
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).json({ error: err?.message ?? 'Internal server error' });
});

const PORT = Number(process.env.PORT || 4000);
if (require.main === module) {
  app.listen(PORT, () => console.log(`ea-platform-backend listening on :${PORT}`));
}
export default app;
