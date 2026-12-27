import './env';
import express from 'express';
import cors from 'cors';
import { initDb, closeDb, flushDb, getDb, saveDb, seedStrategies } from './store';
import { strategiesRouter } from './routes/strategies';
import { licensesRouter } from './routes/licenses';
import { mt5Router } from './routes/mt5';
import { stakingRouter } from './routes/staking';
import { miningRouter } from './routes/mining';
import { aiRouter } from './routes/ai';
import { catalogRouter } from './routes/catalog';
import { adminRouter } from './routes/admin';
import { rateLimit } from './rateLimit';
import { seedEnvAiKeys } from './ai/keyPool';
import crypto from 'crypto';

const app = express();
app.disable('x-powered-by');
// Render sits behind one proxy hop; trust it so req.ip is the real client
// (rate limiting keys on it). Do not raise this without checking the host.
app.set('trust proxy', 1);

// Security headers for a JSON API (no HTML is served from here).
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
});

// Request id + one-line access log (method/path/status/ms only —
// never bodies, tokens, signatures or API keys).
app.use((req, res, next) => {
  const id = crypto.randomBytes(6).toString('hex');
  res.setHeader('X-Request-Id', id);
  const started = Date.now();
  res.on('finish', () => {
    console.log(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - started}ms #${id}`);
  });
  next();
});

const corsOrigin = process.env.CORS_ORIGIN;
if (!corsOrigin) console.warn('CORS_ORIGIN 未設定：目前允許所有來源，正式部署請設定白名單');
app.use(cors({
  origin: corsOrigin ? corsOrigin.split(',').map(s => s.trim()).filter(Boolean) : true,
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: false,
  maxAge: 86400,
}));
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

// General API rate limit; auth endpoints get a stricter one in admin.ts.
app.use('/api', rateLimit({ windowMs: 60_000, max: 300, name: 'api' }));

// Load persisted state before serving: PostgreSQL when DATABASE_URL is set
// (admin edits survive restarts), otherwise the local JSON file. If the
// database is configured but unreachable we fail fast instead of silently
// serving throwaway in-memory data.
const dbReady = (async () => {
  await initDb();
  if (getDb().strategies.length === 0) { getDb().strategies = seedStrategies(); saveDb(); }
  seedEnvAiKeys();
  await flushDb();
})();

app.get('/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, service: 'ea-platform-backend', time: new Date().toISOString(), uptimeSeconds: Math.floor(process.uptime()) });
});
app.get('/', (_req, res) => res.json({ ok: true, service: 'ea-platform-backend', endpoints: ['/api/strategies', '/api/licenses/buy', '/api/license/check', '/api/licenses/:user', '/api/mt5/bind', '/api/v1/mt5/bind', '/api/v1/mt5/report', '/api/mt5/bindings/:user', '/api/staking/stake|unstake|claim', '/api/staking/:user', '/api/mining/session', '/api/mining/preview', '/api/mining/:user', '/api/ai/buy-credits', '/api/ai/generate', '/api/ai/backtest', '/api/ai/publish', '/api/v1/catalog', '/api/v1/admin/nonce', '/api/v1/admin/login', '/api/v1/admin/catalog', '/api/v1/admin/overview'] }));

app.use('/api/strategies', strategiesRouter);
app.use('/api/licenses', licensesRouter);
app.use('/api/license', licensesRouter); // /api/license/check shares the router
app.use('/api/mt5', mt5Router);
app.use('/api/v1/mt5', mt5Router);
app.use('/api/v1/strategies', mt5Router); // live-stats / live-report.csv
app.use('/api/staking', stakingRouter);
app.use('/api/mining', miningRouter);
app.use('/api/v1/mining', miningRouter);
app.use('/api/ai', aiRouter);
app.use('/api/v1/ai', aiRouter);
app.use('/api/v1/catalog', catalogRouter);
app.use('/api/v1/admin', adminRouter);

// Unknown routes answer JSON 404 instead of Express' HTML page.
app.use((_req, res) => { res.status(404).json({ error: '找不到這個 API 路徑' }); });

// Error handler (must be last). Client errors (bad JSON, body too large)
// keep their status; internal details are logged, not leaked to callers.
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = Number(err?.status ?? err?.statusCode ?? 500);
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: status === 413 ? '請求內容太大' : '請求格式不正確' });
  }
  console.error(err);
  res.status(500).json({ error: '伺服器發生錯誤，請稍後再試' });
});

const PORT = Number(process.env.PORT || 4000);
if (require.main === module) {
  dbReady.then(() => {
    const server = app.listen(PORT, () => console.log(`ea-platform-backend listening on :${PORT}`));
    // Render sends SIGTERM on deploy/sleep: stop taking new requests, let
    // in-flight ones finish, and flush pending Postgres writes.
    const shutdown = (signal: string) => {
      console.log(`${signal} received, shutting down`);
      server.close(() => { void closeDb().finally(() => process.exit(0)); });
      setTimeout(() => process.exit(0), 10_000).unref();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  }).catch((err) => {
    console.error('資料庫初始化失敗，後端未啟動:', err?.message ?? err);
    process.exit(1);
  });
}
export default app;
