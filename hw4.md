# 作業四：UML 類別圖、循序圖、活動圖

> 專題：外匯自動交易 EA 販售平台（EAT）
>
> 本文件的使用案例編號與 `hw3.md` 一致，循序圖與活動圖針對 UC-02 購買授權、UC-04 質押 EAT、UC-06 AI 生成 EA 三個使用案例繪製。

## 1. UML 類別圖

```mermaid
classDiagram
    class User {
        +String userId
        +String walletAddress
        +double eatBalance
        +double usdtBalance
        +double usdcBalance
        +connectWallet()
        +viewStrategies()
        +buyLicense()
        +stake()
    }
    class Provider {
        +String providerId
        +String name
        +String walletAddress
        +double totalRevenue
        +listStrategy()
        +viewRevenue()
    }
    class Strategy {
        +String strategyId
        +String name
        +String symbol
        +String timeframe
        +double monthlyPrice
        +double buyoutPrice
        +double winRate
        +double profitFactor
        +double maxDrawdown
        +getPerformance()
    }
    class License {
        +String licenseId
        +String strategyId
        +String userId
        +String plan
        +Date startDate
        +Date endDate
        +String status
        +isValid()
        +isExpired()
    }
    class LicenseManager {
        +buyLicense(strategyId, days)
        +hasValidLicense(user, strategyId)
        +getLicense(user, strategyId)
    }
    class StakingPosition {
        +String positionId
        +String userId
        +double amount
        +int lockPeriod
        +double weight
        +double rewardAccrued
        +claimReward()
        +withdraw()
    }
    class StakingPool {
        +double totalStaked
        +double rewardPool
        +stake(amount, lockPeriod)
        +withdraw(positionId)
        +claimReward(positionId)
    }
    class MiningSession {
        +String sessionId
        +String userId
        +String strategyId
        +double principal
        +Date startTime
        +double hoursRun
        +double rewardEarned
        +settle()
    }
    class MiningPool {
        +double totalPool
        +double allocated
        +recordSession(session)
        +getReward(miners, mined)
    }
    class AIGeneration {
        +String generationId
        +String userId
        +String idea
        +String code
        +double profitFactor
        +double maxDrawdown
        +String status
        +generate()
        +backtest()
        +submitForListing()
    }
    class EATToken {
        +int totalSupply
        +transfer(to, amount)
        +approve(spender, amount)
        +balanceOf(account)
    }
    class Transaction {
        +String txHash
        +String type
        +double amount
        +Date timestamp
        +String status
    }

    User "1" -- "*" License : 持有
    User "1" -- "*" StakingPosition : 質押
    User "1" -- "*" MiningSession : 挖礦
    User "1" -- "*" AIGeneration : 生成
    Provider "1" -- "*" Strategy : 上架
    Strategy "1" -- "*" License : 授權標的
    Strategy "1" -- "*" MiningSession : 挖礦標的
    License "*" -- "1" LicenseManager : 驗證
    StakingPosition "*" -- "1" StakingPool : 歸屬
    MiningSession "*" -- "1" MiningPool : 歸屬
    EATToken "1" -- "*" Transaction : 記錄
    LicenseManager -- EATToken : 收付 EAT
    StakingPool -- EATToken : 收付 EAT
    MiningPool -- EATToken : 發放 EAT
```

**說明**：

- `User` 與 `Provider` 是系統的兩種主要角色，錢包地址是使用者的識別方式，平台不保存私鑰。
- `Strategy` 是市集的核心，一支策略可對應多張 `License`、多筆 `MiningSession`。
- `LicenseManager`、`StakingPool`、`MiningPool` 是部署在 Sepolia 的智能合約類別，負責鏈上的授權、分潤、質押與挖礦邏輯。
- `AIGeneration` 記錄一次 AI 生成的結果，包含回測的獲利因子與最大回撤，通過門檻才能轉為上架的 `Strategy`。

## 2. 循序圖

### 2.1 UC-02 購買授權

```mermaid
sequenceDiagram
    actor 使用者
    participant 前端 as 平台前端
    participant 錢包 as MetaMask
    participant 合約 as LicenseManager
    participant 後端 as 後端驗證服務
    participant MT5 as MT5 客戶端

    使用者->>前端: 選擇策略與方案
    前端->>使用者: 顯示價格（月租 / 買斷）
    使用者->>錢包: 確認授權 EAT 扣款
    錢包-->>前端: 授權完成
    使用者->>合約: buyLicense（策略編號、天數）
    合約->>合約: 依 60 / 30 / 10 分帳
    合約-->>前端: 授權寫入成功、回傳收據
    前端-->>使用者: 顯示授權生效與到期日
    使用者->>MT5: 綁定授權、載入 EA
    MT5->>後端: 驗證授權 hasValidLicense
    後端-->>MT5: 授權有效，允許開單
```

### 2.2 UC-04 質押 EAT

```mermaid
sequenceDiagram
    actor 使用者
    participant 前端 as 平台前端
    participant 錢包 as MetaMask
    participant 合約 as StakingPool

    使用者->>前端: 進入資產中心，點選質押池
    前端->>使用者: 顯示鎖定期權重與目前質押總量
    使用者->>前端: 選擇鎖定期、輸入金額
    使用者->>錢包: 確認授權與質押交易
    錢包-->>前端: 交易送出
    前端->>合約: stake（金額、鎖定期）
    合約-->>前端: 質押部位建立
    前端-->>使用者: 顯示部位、權重與到期日
    合約->>合約: 授權收入進帳，按權重累計獎勵
    使用者->>合約: claimReward
    合約-->>使用者: 獎勵發到錢包
    使用者->>合約: 鎖定期結束後 withdraw
    合約-->>使用者: 取回質押本金
```

### 2.3 UC-06 AI 生成 EA

```mermaid
sequenceDiagram
    actor 使用者
    participant 前端 as 平台前端
    participant AI as AI 服務
    participant 回測 as 回測引擎
    participant 合約 as LicenseManager

    使用者->>前端: 輸入交易想法
    前端->>前端: 檢查當日免費額度（每天 3 次）
    alt 免費額度用完
        前端->>使用者: 每次生成扣 10 EAT
        使用者->>前端: 確認扣款
    end
    前端->>AI: 生成 MQL5 EA 程式碼
    AI-->>前端: 回傳程式碼
    前端->>回測: 執行回測
    回測-->>前端: 獲利因子、最大回撤
    前端-->>使用者: 顯示回測結果
    alt 通過門檻（獲利因子 ≥ 1.2、最大回撤 ≤ 20%）
        使用者->>前端: 繳交 500 EAT 上架費
        前端->>合約: 記錄上架
        合約-->>前端: 上架完成
        前端-->>使用者: EA 出現在策略市集
    else 未通過門檻
        前端-->>使用者: 顯示未通過原因，可修改重測
    end
```

## 3. 活動圖

### 3.1 UC-02 購買授權

```mermaid
flowchart TD
    S([開始]) --> A[瀏覽策略市集]
    A --> B[選擇授權方案]
    B --> C{錢包 EAT 餘額足夠？}
    C -- 否 --> D[提示餘額不足\n導向測試幣水龍頭]
    D --> E([結束])
    C -- 是 --> F[MetaMask 確認授權扣款]
    F --> G[呼叫合約買授權]
    G --> H{交易成功？}
    H -- 否 --> I[顯示失敗原因]
    I --> E
    H -- 是 --> J[依 60 / 30 / 10 分帳\n授權寫入鏈上]
    J --> K[顯示授權收據與到期日]
    K --> L[綁定 MT5 並驗證授權]
    L --> M{授權有效？}
    M -- 否 --> I
    M -- 是 --> N[可開始使用策略]
    N --> E
```

### 3.2 UC-04 質押 EAT

```mermaid
flowchart TD
    S([開始]) --> A[進入資產中心質押池]
    A --> B[選擇鎖定期與金額]
    B --> C{錢包 EAT 餘額足夠？}
    C -- 否 --> D[提示餘額不足]
    D --> E([結束])
    C -- 是 --> F[MetaMask 確認質押交易]
    F --> G[質押部位建立]
    G --> H[授權收入按權重累計獎勵]
    H --> I{要領獎勵？}
    I -- 是 --> J[領取獎勵到錢包]
    J --> K{鎖定期到了？}
    I -- 否 --> K
    K -- 否 --> L[顯示剩餘天數\n繼續累計]
    L --> H
    K -- 是 --> M[取回質押本金]
    M --> E
```

### 3.3 UC-06 AI 生成 EA

```mermaid
flowchart TD
    S([開始]) --> A[輸入交易想法]
    A --> B{當日免費額度\n還有剩？}
    B -- 是 --> D[AI 生成 MQL5 程式碼]
    B -- 否 --> C{錢包 EAT 夠扣 10 顆？}
    C -- 否 --> Z[提示餘額不足]
    Z --> E([結束])
    C -- 是 --> D
    D --> F[執行回測]
    F --> G[顯示獲利因子與最大回撤]
    G --> H{通過門檻？\n獲利因子 ≥ 1.2\n最大回撤 ≤ 20%}
    H -- 否 --> I[顯示未通過原因]
    I --> J{要修改重測？}
    J -- 是 --> A
    J -- 否 --> E
    H -- 是 --> K[繳交 500 EAT 上架費]
    K --> L[EA 上架到策略市集]
    L --> E
```
