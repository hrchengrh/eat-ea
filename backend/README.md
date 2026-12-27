# EAT Forex EA Marketplace — Backend

Node 20+ / TypeScript / Express. Store persisted to PostgreSQL when
`DATABASE_URL` is set (whole Db document in one `eat_kv` jsonb row), otherwise
to the JSON file `data/db.json`. This is the backend for the EA marketplace frontend
(artifact `wai-hui-ei-jiao-yi-ping-tai`); contracts live in `../contracts/`
and are not touched by this backend.

> **iAI terms note:** NKUST iAI is limited to class / homework / projects /
> research, not commercial use. iAI must **not** power the commercial
> marketplace AI service in production — use it only for the school/demo
> prototype, or a commercial API for the live service. In this backend iAI
> is used only when the user supplies their own iAI key per request
> (`iaiApiKey` in the body) or the server has `IAI_API_KEY` set; otherwise
> the AI endpoint falls back to a clearly-labelled local template generator.

## Setup & run

```bash
cd backend
cp .env.example .env   # fill in placeholders; never commit a real .env
npm install
npm run dev            # ts-node-dev, port 4000
# or
npm run build && npm start
npm test               # build + node smoke test (test/smoke.mjs)
```

Env: `PORT=4000`, `DATABASE=data/db.json`, `JWT_SECRET=<placeholder>`,
`IAI_API_KEY=<user key, optional>`, `IAI_BASE_URL=https://www.iai.nkust.edu.tw/aihub`,
`IAI_MODEL=Furen-coder`.

## 持久化：PostgreSQL（後台修改重啟不消失）

Render 免費版檔案系統是暫時的，`data/db.json` 重啟就洗掉，管理員後台改的
AI 金鑰、策略價格、MT5 綁定都會消失。設定 `DATABASE_URL` 後，整份資料改存
PostgreSQL（單表 `eat_kv`，key=`db` 的 jsonb），後台直接修改、重啟永久保留。
沒設 `DATABASE_URL` 時維持 JSON 檔，本機開發與測試不受影響。
首次連上空資料庫會用現有 seed（與本機 `db.json` 若存在）初始化，之後所有
修改都進資料庫。`DATABASE_URL` 設錯或連不上時後端會直接啟動失敗，不會假裝
用暫時資料服務。

免費建立（Neon）步驟：

1. 開 https://neon.tech，用 GitHub 帳號登入。
2. Create project，名稱隨意（例如 `eat`），地區選離台灣近的（Singapore）。
3. 建立後在 Dashboard 複製 connection string（`postgresql://...` 開頭那串，
   含密碼，不要公開分享）。
4. Render 後台 → eat-backend → Environment → Add Environment Variable：
   Key 填 `DATABASE_URL`，Value 貼上 connection string，存檔。
5. Manual Deploy 最新版，等 Live。Log 出現「已從 PostgreSQL 載入資料」或
   「PostgreSQL 為空，已用現有資料初始化」就是接上了。
6. 之後 AI 金鑰、策略價格直接在管理員後台改就好，不用再貼環境變數，
   重啟也不會消失。（`IAI_API_KEYS` 環境變數種子仍可用，兩邊會合併去重。）

## Numbers implemented (must match frontend + contracts)

| Rule | Value |
|---|---|
| EAT total supply | 100,000,000 |
| Licence split | provider **60%** / platform **30%** / staking pool **10%** |
| AI credits | **1 EAT = 100 credits**; EA generation costs **1200 credits** (= 12 EAT), charged **first** |
| AI listing fee | **500 EAT** (publish, after backtest + live pass) |
| Mining reward | `R = 40 / sqrt(N miners on strategy) * 0.5^floor(totalEvents/500)`; per-strategy cap **250,000 EAT**; pool cap **25,000,000 EAT** |
| Mining rules | live only (demo ineligible), min **4h** per session, max **1 session / strategy / 4h**, max **6 sessions / user / day** |
| Staking | rewards **only** from accumulated licence-revenue pool (10% split), pro-rata; **no minting** |
| Backtest thresholds | profitFactor **>= 1.3**, maxDrawdown **<= 20%**, winRate **>= 45%** |
| Licence | monthly = months × 30 days; buyout = 10 years |

Mining preview examples (verified by `npm test`): `(miners=1, events=0) = 40`;
`(10, 200) ≈ 12.65`; `(50, 1200) ≈ 1.41`.

## API

| Method & path | Body / query | Notes |
|---|---|---|
| `GET /health` | — | `{ok:true}` |
| `GET /api/strategies` | — | 6 seeded strategies |
| `GET /api/strategies/:id` | — | 404 if unknown |
| `POST /api/licenses/buy` | `{user, strategyId, months\|buyout, eatPaid}` | Applies 60/30/10 split to ledger; rejects under-payment |
| `POST /api/license/check` | `{user, strategy}` | `{valid, expiresAt}` — the endpoint MT5 EA licence checks call |
| `GET /api/licenses/:user` | — | User's licences |
| `POST /api/mt5/bind` | `{user, accountNumber, broker, live}` | `miningEligible = live`; demo flagged ineligible |
| `GET /api/mt5/bindings/:user` | — | Bindings |
| `POST /api/staking/stake` | `{user, amountEAT}` | |
| `POST /api/staking/unstake` | `{user, amountEAT}` | |
| `POST /api/staking/claim` | `{user}` | Pro-rata share of licence-revenue pool only |
| `GET /api/staking/:user` | — | Stake + pending reward |
| `POST /api/mining/session` | `{user, strategyId, hoursRun, live}` | Rejects demo / <4h / duplicate-in-4h / >6 per day |
| `GET /api/mining/preview?miners=&events=` | — | Same formula as contracts |
| `GET /api/mining/:user` | — | Sessions + total reward |
| `POST /api/ai/buy-credits` | `{user, eatAmount}` | 1 EAT = 100 credits |
| `POST /api/ai/generate` | `{user, idea, iaiApiKey?, model?}` | Charges 1200 credits first, then iAI `POST {IAI_BASE_URL}/v1/chat/completions` (model `Furen-coder` default, `Authorization: Bearer <user key>` — key never logged/stored). Returns `{eaId, engine: "iai" \| "template-fallback", warning?, code}` |
| `POST /api/ai/backtest` | `{eaId}` | **Simulated** backtest, pass/fail vs thresholds above |
| `POST /api/ai/publish` | `{eaId, livePass?}` | Requires backtest pass + live pass; 500 EAT listing fee recorded in ledger |
| `GET /api/ai/credits/:user`, `GET /api/ai/generations/:user` | — | Balances / history |

## AI skill prompt

`src/ai/skillPrompt.ts` instructs the model to infer entry / indicator /
timeframe / symbol / lot / SL-TP, output **one** complete commented MQL5 EA
with input parameters and `OnTick`, include a **licence-check hook as a
documented placeholder** (MT5 cannot call REST directly — the backend
performs the check via `POST /api/license/check`), and **never trade without
a valid licence**.

## Store

`src/store.ts` — collections: `strategies, licenses, mt5Bindings, stakes,
miningSessions, aiCredits, eaGenerations, ledger`, plus
`miningPoolDistributed` and `stakingPoolBalance`. Seeded from `src/seed.ts`
(same 6 strategies as the frontend: Multi-Currency Basket Momentum +97.2%,
Gold Trend Hunter +86.4%, GBP Breakout Momentum +63.1%, EUR/USD Mean
Reversion, JPY Carry Trend, Nasdaq Scalper).

## MT5 綁定與交易回報

- `POST /api/v1/mt5/bind`：`{ user, accountNumber, broker, strategyId?, principalUSDT?, investorPassword? }`
  唯讀密碼以 AES-256-GCM 加密保存（環境變數 `MT5_SECRET_KEY`，未設定時拒絕保存密碼），回應永不含密碼。
  回應含一次性 `reportToken`，綁定後狀態 `waiting`，不計時。
- `POST /api/v1/mt5/report`：EA 每筆交易回報
  `{ bindingId, token, trade: { ticket, symbol, profit, time }, balance?, equity? }`
  或批次 `{ bindingId, token, trades: [...] }`。
  第一筆回報寫入 `startedAt` 開始計時，之後只累積 `tradeCount` / `lastReportAt`。
- `GET /api/mt5/bindings/:user`：查綁定狀態（不含密碼與 token）。

目前後端不會主動連 MT5 伺服器讀數據；數據由 EA 透過回報端點送入。

## MT5 實盤數據
- POST /api/v1/mt5/report：橋接程式回報 {bindingId, token, balance, equity, positions[], deals[]}，deals 以 ticket 去重，第一筆開始計時。
- GET /api/v1/strategies/:id/live-stats：公開匿名統整（帳號數、總營利、勝率、筆數、最大回撤、月營利、淨值曲線、持倉）。
- GET /api/v1/strategies/:id/live-report.csv：營利報表下載（Time,Ticket,Symbol,Type,Volume,Price,Commission,Swap,Profit）。

## 挖礦發獎 / AI 付款驗證
- POST /api/v1/mining/claim {wallet, strategyId, bindingId?}：後端驗 MT5 綁定與 4 小時計時，獎勵金額由 MiningPool 合約算，attester 錢包送 recordSession。需環境變數 ATTESTER_PRIVATE_KEY（測試網暫用部署錢包私鑰，正式版換專用 attester 錢包並在合約 addAttester）、SEPOLIA_RPC_URL。沒設 key 回 503，不假發。
- POST /api/v1/ai/verify-payment {wallet, txHash, amountEAT}：驗 Sepolia 上 EAT Transfer 到平台錢包，txHash 單次使用。
