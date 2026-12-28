# SAP B1 DEMO QA 文件 — 網頁發佈 + 補充說明系統

本目錄(`web/`)是 QA 文件的**網頁發佈版**,可整個推到 GitHub 仓库搭配 GitHub Pages 使用;
「補充說明」功能(匿名輸入、可貼圖、即時顯示)由 **Cloudflare Workers + KV + R2** 免費額度實現。

## 檔案清單

| 檔案 | 用途 |
|---|---|
| `sap-b1-qa-20261224.html` | QA 主頁面(含補充說明元件) |
| `sap-b1-demo-notes-20261224.html` | 演示備忘頁面 |
| `comments.js` | 補充說明前端元件(每題下方自動注入評論區) |
| `comments.css` | 補充說明樣式 |
| `worker/worker.js` | Cloudflare Worker API(讀寫評論、上傳圖片、管理刪除) |
| `worker/wrangler.toml` | Worker 部署設定 |

> 注意:專案根目錄的 `sap-b1-qa-20261224.html` 是本機原版(無評論元件);
> 本目錄是發佈版。之後若修改內容,兩份要同步。

## 架構

```
用戶瀏覽器(GitHub Pages 上的 HTML)
    │  讀/寫評論、貼圖
    ▼
Cloudflare Worker(sap-b1-comments)
    ├──► KV 命名空間 COMMENTS_KV:存評論文字(鍵 t:<主題id>)
    └──► R2 bucket sap-b1-images:存圖片(由 Worker 串流讀取,bucket 不公開)
```

- HTML 檔本身**不會被修改**;評論存在 Cloudflare,頁面載入時動態顯示
- 用戶端無須任何帳號;暱稱可留白(匿名)
- 每 IP 每小時最多 5 則(防洗版,可在 `worker/worker.js` 顶部 `RATE_LIMIT_PER_HOUR` 調整)

## 部署步驟

### 0. 前置
- Node.js(本機已安裝 v26 ✓)
- Cloudflare 帳號:免費註冊 <https://dash.cloudflare.com/sign-up>(Workers/KV 免信用卡;R2 若提示付款方式,可設 $0 支出上限)

### 1. 安裝 Wrangler 並登入
```
npm install -g wrangler
wrangler login
```
(瀏覽器會開啟 Cloudflare 授權頁,登入後允許)

### 2. 建立 KV 與 R2
```
cd D:\Claude\SAP_B1_Learning\web\worker
wrangler kv namespace create COMMENTS_KV
```
把指令輸出中的 `id`(一串英數字)貼進 `wrangler.toml` 的 `id = "..."`:

```
wrangler r2 bucket create sap-b1-images
```

### 3. 設定管理密碼並部署
```
wrangler secret put ADMIN_PASSWORD
```
(輸入一個只有你知道的刪除密碼;加密儲存,不會出现在任何檔案)

```
wrangler deploy
```
部署成功時會輸出 Worker 網址,例如:
`https://sap-b1-comments.<你的子網域>.workers.dev`

### 4. 讓頁面对接 API
用文字編輯器打開 `sap-b1-qa-20261224.html`,找到最下方引入 `comments.js` 的標籤,
把 `data-api` 改成第 3 步的 Worker 網址:

```html
<script src="comments.js" data-api="https://sap-b1-comments.mioz-ku.workers.dev" defer></script>
```

> **本專案實際部署結果(2026-12-28)**:Worker 網址為
> `https://sap-b1-comments.mioz-ku.workers.dev`(帳號子網域為 `mioz-ku`),
> 已填入 `sap-b1-qa-20261224.html` 的 `data-api`。
```

### 5. 推上 GitHub 並開啟 Pages
1. 把本目錄所有檔案推到仓库 `spku-tw/SAP_B1_DEMO` 的根目錄
2. 仓库 → Settings → Pages → Source 選「Deploy from a branch」→ Branch 選 `main` / `(root)` → Save
3. 約 1–2 分鐘後開站:
   - QA 頁:`https://spku-tw.github.io/SAP_B1_DEMO/sap-b1-qa-20261224.html`
   - 備忘頁:`https://spku-tw.github.io/SAP_B1_DEMO/sap-b1-demo-notes-20261224.html`

## 本機測試(部署前可先試)

```
cd D:\Claude\SAP_B1_Learning\web\worker
wrangler dev
```
預設服務位置 `http://localhost:8787`。把 HTML 的 `data-api` 改成
`http://localhost:8787` 再用瀏覽器打開(建議用簡易伺服器,如
`npx serve D:\Claude\SAP_B1_Learning\web`),即可測試提交與貼圖。

## 日常管理

- **刪除垃圾評論**:網址後加 `?admin=1` 開啟頁面,每則評論会出现「刪除」按鈕,
  點擊後輸入管理密碼即可;或用指令列:
  ```
  curl -X DELETE "https://<worker網址>/comments" -H "Content-Type: application/json" -H "X-Admin-Password: <密碼>" -d "{\"topic\":\"t-xxxx\",\"id\":\"xxxx\"}"
  ```
  (topic 與 id 可從 `GET /comments?topic=...` 的回應 JSON 中找到)
- **調整限速/圖片上限**:改 `worker/worker.js` 顶部的常數後重新 `wrangler deploy`
- **查看/備份數據**:Cloudflare 控制台 → Storage & Databases → KV,
  鍵格式為 `t:<主題id>`;圖片在 R2 bucket `sap-b1-images`

## 已知注意事項

- 主題 id 由「分類+提問人+標題」雜湊產生:**卡片重新編號不影響評論**,
  但**修改標題**会让旧评论找不到(視為新主題)
- 兩人同時對同一題送出時,極小機率一則被蓋掉(KV 無交易鎖);此場景頻率低,可忽略
- GitHub Pages 與評論區皆為**公開**內容,請勿張貼機密或個資
- 免費額度:Workers 10 萬請求/天、KV 10 萬讀/1,000 寫/天、R2 10GB/月(下載免費)——
  學習專案用量遠低於此