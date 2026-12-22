# ⚡ AlphaPulse · 美股標普 500 量化動能終端

自動化美股標普 500 多因子動能篩選、歐奈爾機構籌碼評級、板塊輪動視覺化與倉位風險試算終端。

## 核心功能

1. **多因子綜合動能排榜（`screener.py` + `screener_io.py`）**：
   - 整合當日爆發力（`pulse`）、均線乖離（`D20 / D50 / D200` 帶封頂保護）、Wilder's RSI(14)、歐奈爾機構吸籌評級（`IBD Acc/Dist A~E` 結合日內收市位置 CLV）、位階、量比（`vol_ratio`）、同板塊相對強度（`sector_pct`）及過熱扣分機制。
   - 內建嚴格 **Schema 驗證**、**交易日單調遞增防回退保護**、**原子寫入** 與 `status.json` 備援警示狀態。
   - 每日自動保留 **`data/history/YYYY-MM-DD.json`** 精簡快照及 **`data/ohlc/<letter>.json`** 120 日 K 線分片（懶載入）。
2. **🔥 今日核心推薦 TOP 5（五重國際量化漏斗）**：
   - 大市風控閘（`SPY` vs `200MA` / `20MA`：開／半倉／關，以及關閘反轉時之「半倉試注」子狀態）；
   - Minervini 52 週強者恆強準則；
   - 歐奈爾口袋支點（Pocket Pivot）；
   - 賣壓極致枯竭（VDU）；
   - 不對稱盈虧比（R:R ≥ 1.8）與財報避雷針（7 日內自動排除）；
   - 支援一鍵匯出結構化 **Top 5 訊號（JSON / CSV）**，預留日後富途程式對接。
3. **專業交易終端介面（`index.html`、`assets/styles.css`、`assets/app.js`）**：
   - 深灰藍終端配色（`#0B0E14` / `#131822` / `#1F2633`），一鍵切換「美股：綠升紅跌／港股：紅升綠跌」；
   - 固定 Market Regime KPI 橫條（S&P 500、Nasdaq、VIX、50/200MA 廣度、基準日期、美東收市狀態、黃色備援提示）；
   - 精簡 8 欄主表（`tabular-nums`、左側固定 Ticker 欄、20 日 Sparkline、低調 A/D 徽章、Hover 複製＋Toast、篩選記憶與 Watchlist）；
   - Slide-over 個股詳情抽屜（電腦版右側滑出／手機版底部彈出）：TradingView Lightweight Charts K 線＋支撐／阻力／止蝕水平虛線、R/R 拆解、倉位風險試算器、同板塊比較；
   - 互動式板塊輪動面板：Heatmap / Treemap 及「相對強弱 × 動能」四象限散點圖；
   - 本機私密持倉與歷史戰績追蹤（100% 存於瀏覽器 `localStorage` 與 repo 快照，**不含任何 API Key 或敏感憑證**）。
4. **GitHub Actions 全自動日更（`.github/workflows/update.yml`）**：
   - 逢美股交易日收市後以離峰時段（`21:37 / 22:43 / 23:47 / 00:37 UTC`）自動執行篩選、JSON 驗證並推送至 GitHub Pages。
