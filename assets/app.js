/* ==========================================================================
   AlphaPulse · 美股量化動能終端 Frontend Logic (Vanilla ES6+)
   - Zero API keys / zero hardcoded demo stocks
   - Strict XSS escaping & numeric sorting
   - Full localStorage persistence (filters, sort, view, theme, US/HK colors,
     watchlist, private portfolio, calculator account/risk)
   - Lazy OHLC shard loading + TradingView Lightweight Charts v4 with
     dashed Support / Resistance / Stop Loss price lines
   ========================================================================== */

(() => {
  'use strict';

  const STORAGE_KEYS = {
    theme: 'ap_theme',
    colorConv: 'ap_color_conv',
    viewMode: 'ap_view_mode',
    filters: 'ap_filters_v2',
    sort: 'ap_sort_v2',
    watchlist: 'my_watchlist',
    portfolio: 'my_portfolio',
    calcAccount: 'calc_account',
    calcRisk: 'calc_risk_pct',
    sectorViz: 'ap_sector_viz',
    sectorSource: 'ap_sector_source',
    top5Collapsed: 'ap_top5_collapsed',
    sectorCollapsed: 'ap_sector_collapsed',
  };

  // --- Application State ---
  const state = {
    stocks: [],
    market: null,
    breadth: null,
    sectorRotation: [],
    gicsRotation: [],
    statusInfo: null,
    historyData: null,
    payloadMeta: {
      market_date: '',
      updated_at: '',
      updated_at_iso: '',
      market_close: null,
      data_status: 'ok',
      is_fallback: false,
      warnings: [],
    },
    ohlcCache: new Map(),      // shardKey -> object | null
    activeDrawerStock: null,
    chartMode: 'lwc',          // 'lwc' | 'tv'
    showMA20: true,
    showMA50: true,
    lwcChart: null,
    lwcResizeObserver: null,
    colorConv: loadRaw(STORAGE_KEYS.colorConv, 'us'),
    theme: loadRaw(STORAGE_KEYS.theme, 'dark'),
    viewMode: loadRaw(STORAGE_KEYS.viewMode, window.innerWidth < 768 ? 'card' : 'table'),
    sectorViz: loadRaw(STORAGE_KEYS.sectorViz, 'treemap'),
    sectorSource: loadRaw(STORAGE_KEYS.sectorSource, 'gics'),
    top5Collapsed: loadRaw(STORAGE_KEYS.top5Collapsed, '0') === '1',
    sectorCollapsed: loadRaw(STORAGE_KEYS.sectorCollapsed, '0') === '1',
    filters: loadJson(STORAGE_KEYS.filters, {
      gateMode: 'all', // all | recommended | eligible | watchlist | portfolio | history
      sector: [],
      accdist: [],
      pos: [],
      cat: [],
      search: '',
    }),
    sort: loadJson(STORAGE_KEYS.sort, { key: 'score', asc: false }),
    watchlist: loadJson(STORAGE_KEYS.watchlist, []),
    portfolio: loadJson(STORAGE_KEYS.portfolio, []),
    calcAccount: Number(loadRaw(STORAGE_KEYS.calcAccount, '100000')) || 100000,
    calcRiskPct: Number(loadRaw(STORAGE_KEYS.calcRisk, '0.5')) || 0.5,
  };

  // Validate loaded filters shape
  if (!state.filters || typeof state.filters !== 'object') {
    state.filters = { gateMode: 'all', sector: [], accdist: [], pos: [], cat: [], search: '' };
  }
  ['sector', 'accdist', 'pos', 'cat'].forEach((k) => {
    if (!Array.isArray(state.filters[k])) state.filters[k] = [];
  });
  if (typeof state.filters.search !== 'string') state.filters.search = '';
  if (!Array.isArray(state.watchlist)) state.watchlist = [];
  if (!Array.isArray(state.portfolio)) state.portfolio = [];

  // Map thematic sector fallback to official GICS only when gics_sector absent
  const THEME_NAMES = new Set(['AI & 半導體', '雲端 & 軟件', '網絡安全', '巨型權重', '生物醫藥', '金融與周期']);

  // --- Safe Helpers ---
  function loadRaw(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  }
  function saveRaw(key, val) {
    try { localStorage.setItem(key, String(val)); } catch {}
  }
  function loadJson(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch {
      return fallback;
    }
  }
  function saveJson(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function num(v, fallback = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function fmtPrice(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    return '$' + Number(v).toFixed(2);
  }

  function fmtPct(v, digits = 2, showPlus = true) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    const n = Number(v);
    return `${showPlus && n > 0 ? '+' : ''}${n.toFixed(digits)}%`;
  }

  function fmtIndex(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    return Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function el(id) {
    return document.getElementById(id);
  }

  // --- Toast Notification ---
  function showToast(msg, type = 'ok') {
    const container = el('toast-container');
    if (!container) return;
    const node = document.createElement('div');
    node.className = `toast ${type}`;
    node.textContent = msg;
    container.appendChild(node);
    setTimeout(() => {
      node.style.opacity = '0';
      node.style.transition = 'opacity 0.2s ease';
      setTimeout(() => node.remove(), 220);
    }, 2400);
  }

  async function copyText(text, successMsg) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      showToast(successMsg || `已複製：${text}`, 'ok');
    } catch {
      showToast('複製失敗，請手動選取複製', 'err');
    }
  }

  // --- Market Close Status (Client-side ET fallback) ---
  function computeClientMarketClose() {
    try {
      const now = new Date();
      const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
      const wd = parts.weekday;
      const mins = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
      if (wd === 'Sat' || wd === 'Sun') return '美東休市（週末）';
      if (mins < 240) return '美東收市（夜盤後）';
      if (mins < 570) return '美東盤前';
      if (mins < 960) return '美東盤中交易';
      if (mins < 1200) return '美東收市（盤後）';
      return '美東已收市';
    } catch {
      return '美東收市';
    }
  }

  // --- Theme & US/HK Color Convention ---
  function applyTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    saveRaw(STORAGE_KEYS.theme, state.theme);
    const btn = el('theme-toggle-btn');
    if (btn) btn.textContent = state.theme === 'dark' ? '🌙' : '☀️';
    if (state.activeDrawerStock && state.lwcChart) {
      renderDrawerChart(state.activeDrawerStock);
    }
  }

  function applyColorConv(conv) {
    state.colorConv = conv === 'hk' ? 'hk' : 'us';
    document.documentElement.setAttribute('data-market-colors', state.colorConv);
    saveRaw(STORAGE_KEYS.colorConv, state.colorConv);
    const lbl = el('color-conv-label');
    if (lbl) lbl.textContent = state.colorConv === 'us' ? '美股 綠升紅跌' : '港股 紅升綠跌';
    renderTop5();
    renderKpiStrip();
    renderSectorViz();
    applyFiltersAndRender();
    if (state.activeDrawerStock) {
      updateDrawerHeader(state.activeDrawerStock);
      renderPeerComparison(state.activeDrawerStock);
      if (state.chartMode === 'lwc') renderDrawerChart(state.activeDrawerStock);
    }
    if (state.filters.gateMode === 'portfolio') renderPortfolioPanel();
    if (state.filters.gateMode === 'history') renderHistoryPanel();
  }

  // --- Data Normalization ---
  function normalizeStock(d) {
    const p = num(d.price, 0);
    const sl = num(d.stop_loss, 0);
    const atr14 = typeof d.atr14 === 'number' && Number.isFinite(d.atr14) ? d.atr14 : Number((p * 0.025).toFixed(2));
    const atrPct = typeof d.atr_pct === 'number' && Number.isFinite(d.atr_pct)
      ? d.atr_pct
      : (p > 0 ? Number(((atr14 / p) * 100).toFixed(2)) : 2.5);
    const spark = Array.isArray(d.sparkline_20)
      ? d.sparkline_20.filter((x) => typeof x === 'number' && Number.isFinite(x))
      : [];
    return {
      rank: num(d.rank, 999),
      watch_rank: d.watch_rank === null || d.watch_rank === undefined ? null : num(d.watch_rank, null),
      eligible: !!d.eligible,
      is_recommended: !!d.is_recommended,
      setup_tag: d.setup_tag || '—',
      filter_status: d.filter_status || '觀望',
      score: num(d.score, 0),
      ticker: String(d.ticker || '').trim(),
      name: String(d.name || d.ticker || '').trim(),
      price: p,
      daily_change: num(d.daily_change, 0),
      ret_5d: typeof d.ret_5d === 'number' && Number.isFinite(d.ret_5d) ? d.ret_5d : null,
      ret_20d: typeof d.ret_20d === 'number' && Number.isFinite(d.ret_20d) ? d.ret_20d : null,
      sparkline_20: spark,
      category: d.category || '睇位',
      position: d.position || '中性',
      sector: d.sector || '綜合 / 其他',
      gics_sector: d.gics_sector || '',
      acc_dist: ['A', 'B', 'C', 'D', 'E'].includes(d.acc_dist) ? d.acc_dist : 'C',
      support: num(d.support, 0),
      stop_loss: sl,
      stop_limit_price: typeof d.stop_limit_price === 'number' && Number.isFinite(d.stop_limit_price)
        ? d.stop_limit_price
        : Number((sl * 0.996).toFixed(2)),
      atr14,
      atr_pct: atrPct,
      trailing_stop_pct: typeof d.trailing_stop_pct === 'number' && Number.isFinite(d.trailing_stop_pct)
        ? d.trailing_stop_pct
        : Number(Math.min(Math.max(atrPct * 1.5, 2.0), 12.0).toFixed(1)),
      trailing_stop_amt: typeof d.trailing_stop_amt === 'number' && Number.isFinite(d.trailing_stop_amt)
        ? d.trailing_stop_amt
        : Number((atr14 * 1.5).toFixed(2)),
      resistance: num(d.resistance, 0),
      rr_ratio: num(d.rr_ratio, 0),
      d20: num(d.d20, 0),
      d50: num(d.d50, 0),
      d200: num(d.d200, 0),
      rsi: num(d.rsi, 50),
      event: d.event || 'Clear',
      event_date: d.event_date || '',
      days_to_earnings: d.days_to_earnings === null || d.days_to_earnings === undefined ? null : num(d.days_to_earnings, null),
      vol_ratio: num(d.vol_ratio, 1.0),
      dollar_vol_20: num(d.dollar_vol_20, 0),
      high_52w: num(d.high_52w, 0),
      low_52w: num(d.low_52w, 0),
      dist_52w_high: typeof d.dist_52w_high === 'number' && Number.isFinite(d.dist_52w_high) ? d.dist_52w_high : null,
      dist_52w_low: typeof d.dist_52w_low === 'number' && Number.isFinite(d.dist_52w_low) ? d.dist_52w_low : null,
      is_pocket_pivot: !!d.is_pocket_pivot,
      is_vdu: !!d.is_vdu,
      is_smooth: !!d.is_smooth,
    };
  }

  // --- Badge Helpers ---
  function setupChipClass(tag) {
    if (!tag) return '';
    if (tag.includes('口袋支點')) return 'pocket';
    if (tag.includes('極致量縮')) return 'vdu';
    if (tag.includes('回踩') || tag.includes('收斂') || tag.includes('放量突破')) return 'pullback';
    if (tag.includes('強勢延伸') || tag.includes('待確認')) return 'ext';
    return '';
  }

  function eventBadgeHtml(stock, compact = false) {
    if (!stock || (stock.event !== 'Block' && stock.event !== 'Soon')) return '';
    const d = stock.days_to_earnings;
    const label = compact
      ? (d != null ? `${d}d績` : '業績')
      : (d != null ? `${d}日業績` : '臨近業績');
    const cls = stock.event === 'Block' ? 'event-block' : 'event-soon';
    return `<span class="event-chip ${cls}" title="財報日 ${escapeHtml(stock.event_date || '')}">${escapeHtml(label)}</span>`;
  }

  function changePillHtml(val) {
    const n = num(val, 0);
    const cls = n > 0 ? 'is-up' : (n < 0 ? 'is-down' : 'is-flat');
    return `<span class="chg-pill ${cls}">${n > 0 ? '+' : ''}${n.toFixed(2)}%</span>`;
  }

  // --- SVG Sparkline (20-day close series) ---
  function sparklineHtml(values, width = 80, height = 24) {
    if (!Array.isArray(values) || values.length < 2) {
      return `<span class="spark-empty" title="將於下次排程更新時自動寫入 20 日走勢">—</span>`;
    }
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const padX = 2;
    const padY = 3;
    const pts = values.map((v, i) => {
      const x = padX + (i / (values.length - 1)) * (width - padX * 2);
      const y = height - padY - ((v - min) / span) * (height - padY * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const first = values[0];
    const last = values[values.length - 1];
    const strokeVar = last >= first ? '--up' : '--down';
    const lastPt = pts[pts.length - 1].split(',');
    const areaPts = `${padX},${height - padY} ${pts.join(' ')} ${width - padX},${height - padY}`;
    return `<svg class="spark-wrap" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">
      <polygon points="${areaPts}" fill="var(${strokeVar})" fill-opacity="0.12"></polygon>
      <polyline points="${pts.join(' ')}" fill="none" stroke="var(${strokeVar})" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></polyline>
      <circle cx="${lastPt[0]}" cy="${lastPt[1]}" r="2" fill="var(${strokeVar})"></circle>
    </svg>`;
  }

  // --- KPI Strip & Fallback Status ---
  function renderKpiStrip() {
    const m = state.market;
    const b = state.breadth;

    // Regime badge
    const rBadge = el('regime-badge');
    const pBadge = el('probe-badge');
    if (rBadge) {
      if (!m) {
        rBadge.textContent = '大市閘：—';
        rBadge.className = 'regime-badge regime-half';
      } else {
        const lbl = m.regime_label || ({ open: '開', half: '半倉', closed: '關' }[m.regime] || '—');
        rBadge.textContent = `大市閘：${lbl}`;
        rBadge.className = `regime-badge regime-${m.regime === 'open' ? 'open' : (m.regime === 'closed' ? 'closed' : 'half')}`;
      }
    }
    if (pBadge) {
      pBadge.classList.toggle('hidden', !(m && m.probe_active));
    }

    // SPY
    const spyP = el('kpi-spy-price');
    const spyC = el('kpi-spy-chg');
    if (spyP && spyC) {
      if (m && m.price != null) {
        spyP.textContent = fmtPrice(m.price);
        const chg = num(m.daily_change_pct, 0);
        spyC.textContent = fmtPct(chg, 2);
        spyC.className = `kpi-delta num ${chg > 0 ? 'up' : (chg < 0 ? 'down' : 'muted')}`;
      } else {
        spyP.textContent = '—';
        spyC.textContent = '—';
      }
    }

    // Nasdaq
    const nqP = el('kpi-nasdaq-price');
    const nqC = el('kpi-nasdaq-chg');
    if (nqP && nqC) {
      const nq = m && m.nasdaq;
      if (nq && nq.price != null) {
        nqP.textContent = fmtIndex(nq.price);
        const chg = num(nq.daily_change_pct, 0);
        nqC.textContent = fmtPct(chg, 2);
        nqC.className = `kpi-delta num ${chg > 0 ? 'up' : (chg < 0 ? 'down' : 'muted')}`;
      } else {
        nqP.textContent = '待更新';
        nqC.textContent = '';
        nqC.className = 'kpi-delta num muted';
      }
    }

    // VIX
    const vxP = el('kpi-vix-price');
    const vxC = el('kpi-vix-chg');
    if (vxP && vxC) {
      const vx = m && m.vix;
      if (vx && vx.price != null) {
        vxP.textContent = Number(vx.price).toFixed(2);
        const chg = num(vx.daily_change_pct, 0);
        vxC.textContent = fmtPct(chg, 2);
        // VIX color: high calm emerald, elevated amber, fear coral
        vxP.style.color = vx.price >= 25 ? '#FB7185' : (vx.price >= 18 ? '#FBBF24' : '#34D399');
        vxC.className = 'kpi-delta num muted';
      } else {
        vxP.textContent = '待更新';
        vxP.style.color = '';
        vxC.textContent = '';
      }
    }

    // Breadth >50MA & >200MA
    const setBreadth = (valElId, barElId, pct) => {
      const vEl = el(valElId);
      const bEl = el(barElId);
      if (!vEl || !bEl) return;
      if (pct == null || !Number.isFinite(Number(pct))) {
        vEl.textContent = '—';
        bEl.style.width = '0%';
        return;
      }
      const p = Math.max(0, Math.min(100, Number(pct)));
      vEl.textContent = `${p.toFixed(1)}%`;
      bEl.style.width = `${p}%`;
      bEl.style.background = p >= 60 ? '#10B981' : (p >= 40 ? '#F59E0B' : '#F43F5E');
    };
    setBreadth('kpi-above-50', 'kpi-bar-50', b && b.above_50ma_pct);
    setBreadth('kpi-above-200', 'kpi-bar-200', b && b.above_200ma_pct);
    if (b) {
      const w50 = el('kpi-ma50-wrap');
      const w200 = el('kpi-ma200-wrap');
      const tip = `20MA: ${b.above_20ma_pct ?? '—'}% · 上升 ${b.up_count ?? 0} / 下跌 ${b.down_count ?? 0} · A/B 籌碼 ${b.acc_ab_count ?? 0}`;
      if (w50) w50.title = `高於 50MA 比例（${tip}）`;
      if (w200) w200.title = `高於 200MA 比例（${tip}）`;
    }

    // Status meta (Top-right)
    const st = state.statusInfo;
    const md = state.payloadMeta.market_date || (st && st.market_date) || '—';
    const upd = state.payloadMeta.updated_at_iso || (st && st.last_success_at) || state.payloadMeta.updated_at || '—';
    const mc = (st && st.market_close && st.market_close.label)
      || (state.payloadMeta.market_close && state.payloadMeta.market_close.label)
      || computeClientMarketClose();

    if (el('meta-market-date')) el('meta-market-date').textContent = md;
    if (el('meta-close-status')) el('meta-close-status').textContent = mc;
    if (el('meta-updated-at')) el('meta-updated-at').textContent = upd;

    // Fallback / Warning yellow pill
    const pill = el('fallback-pill');
    const banner = el('fallback-banner');
    const list = el('fallback-banner-list');
    const title = el('fallback-banner-title');
    const isFallback = !!(state.payloadMeta.is_fallback || (st && st.is_fallback));
    const errs = (st && Array.isArray(st.errors)) ? st.errors : [];
    const warns = [
      ...(state.payloadMeta.warnings || []),
      ...((st && Array.isArray(st.warnings)) ? st.warnings : []),
    ];
    const uniqueWarns = [...new Set(warns.filter(Boolean))];
    const hasNotice = isFallback || errs.length > 0 || uniqueWarns.length > 0;

    if (pill) {
      pill.classList.toggle('hidden', !hasNotice);
      pill.textContent = isFallback ? '⚠ 備援數據' : `⚠ ${uniqueWarns.length} 項提醒`;
    }
    if (list && title && hasNotice) {
      title.textContent = isFallback
        ? '目前顯示上一交易日有效備援數據（最新抓取未通過驗證）：'
        : '數據完整性檢查提醒（不影響正常瀏覽）：';
      const items = [...errs, ...uniqueWarns];
      list.innerHTML = items.map((msg) => `<li>${escapeHtml(msg)}</li>`).join('');
    } else if (banner) {
      banner.classList.add('hidden');
    }
  }

  // --- TOP 5 Dynamic Picks & Futu Signal Export ---
  function getTop5Stocks() {
    return state.stocks
      .filter((s) => s.watch_rank !== null)
      .sort((a, b) => a.watch_rank - b.watch_rank);
  }

  function renderTop5() {
    const grid = el('top5-grid');
    if (!grid) return;

    const top5 = getTop5Stocks();
    const recCountEl = el('count-recommended');
    if (recCountEl) recCountEl.textContent = String(top5.length);

    const m = state.market;
    const titleEl = el('top5-title-text');
    const subEl = el('top5-subtitle-text');
    const tagEl = el('top5-status-tag');

    if (m && m.regime === 'closed' && m.probe_active) {
      const cand = m.probe_candidate;
      if (titleEl) titleEl.textContent = '大市關閘 ＋ 半倉試注';
      if (tagEl) { tagEl.textContent = '只試一隻'; tagEl.className = 'section-tag probe'; }
      if (subEl) {
        subEl.textContent = cand
          ? `反轉訊號 ${m.probe_signal_count || 0}/3 成立：僅建議以 1/4–1/2 正常注碼試注 ${cand.ticker}（止蝕 $${cand.stop_loss}），其餘僅供觀察。`
          : '反轉訊號成立，但暫無「確認」候選，今日全部僅供觀察。';
      }
    } else if (m && m.regime === 'closed') {
      if (titleEl) titleEl.textContent = '今日觀察候選 TOP 5';
      if (tagEl) { tagEl.textContent = '關閘 · 暫停新開倉'; tagEl.className = 'section-tag danger'; }
      if (subEl) subEl.textContent = 'SPY 處於 200MA 下方觸發大市風控，以下動態名單僅供觀察，待站回 200MA 後再評估部署。';
    } else if (m && m.regime === 'half') {
      if (titleEl) titleEl.textContent = '今日核心推薦 TOP 5';
      if (tagEl) { tagEl.textContent = '半倉風控 50%'; tagEl.className = 'section-tag warn'; }
      if (subEl) subEl.textContent = 'SPY 站於 200MA 上但短線乖離偏弱，控制單筆風險並優先挑選高盈虧比形態股。';
    } else {
      if (titleEl) titleEl.textContent = '今日核心推薦 TOP 5';
      if (tagEl) { tagEl.textContent = `動態精選 ${top5.length} 隻`; tagEl.className = 'section-tag ok'; }
      if (subEl) subEl.textContent = '依五重硬核量化漏斗每日動態更新，無任何寫死示範資料。';
    }

    if (top5.length === 0) {
      grid.innerHTML = `<div class="top5-empty">今日未有同時通過全部硬閘與盈虧比條件的推薦股票，建議保持現金觀望。</div>`;
      return;
    }

    const probeTicker = m && m.probe_active && m.probe_candidate ? m.probe_candidate.ticker : null;
    const isClosed = m && m.regime === 'closed';

    grid.innerHTML = top5.map((s) => {
      const isProbe = probeTicker === s.ticker;
      const chgCls = s.daily_change > 0 ? 'up' : (s.daily_change < 0 ? 'down' : 'muted');
      const warnStatus = s.filter_status === '不宜' || s.filter_status === '規避'
        ? `<span class="event-chip event-soon" title="舊版資料 RSI=73 邊界提醒，新版 screener.py 已對齊門檻">${escapeHtml(s.filter_status)}</span>`
        : '';
      return `
        <button class="top5-card ${isProbe ? 'is-probe' : ''}" type="button" data-open-ticker="${escapeHtml(s.ticker)}">
          <div class="top5-card-head">
            <span class="rank-pill">#${s.watch_rank}</span>
            <span class="num ${chgCls}" style="font-size:11px; font-weight:700;">${fmtPct(s.daily_change, 2)}</span>
          </div>
          <div class="top5-identity">
            <span class="top5-ticker">${escapeHtml(s.ticker)}</span>
            <span class="top5-price">${fmtPrice(s.price)}</span>
          </div>
          <div class="top5-sector">${escapeHtml(s.name !== s.ticker ? `${s.name} · ${s.sector}` : s.sector)}</div>
          <div class="top5-tags">
            <span class="ad-badge ad-${s.acc_dist}" style="width:20px; height:19px; font-size:10px;">${s.acc_dist}</span>
            <span class="setup-chip ${setupChipClass(s.setup_tag)}">${escapeHtml(s.setup_tag)}</span>
            ${isProbe ? '<span class="event-chip event-soon">試注候選</span>' : ''}
            ${warnStatus}
            ${eventBadgeHtml(s, true)}
          </div>
          <div class="top5-zone-line">
            <span class="muted">${isProbe ? '試注區' : (isClosed ? '觀察區' : '參考入場')}</span>
            <strong class="num" style="color:${isClosed ? 'var(--text-secondary)' : 'var(--emerald)'};">${fmtPrice(s.support)} – ${fmtPrice(s.price)}</strong>
          </div>
          <div class="top5-levels">
            <div class="top5-level-cell">
              <span>止蝕</span>
              <strong style="color:var(--coral);">${fmtPrice(s.stop_loss)}</strong>
            </div>
            <div class="top5-level-cell">
              <span>阻力</span>
              <strong style="color:var(--sky);">${fmtPrice(s.resistance)}</strong>
            </div>
            <div class="top5-level-cell" style="text-align:right;">
              <span>R/R</span>
              <strong style="color:var(--amber-text);">${s.rr_ratio.toFixed(1)}:1</strong>
            </div>
          </div>
        </button>`;
    }).join('');
  }

  function buildExportRows() {
    const m = state.market || {};
    const regime = m.regime || 'half';
    const allow = regime === 'open' || regime === 'half';
    const md = state.payloadMeta.market_date || '';
    return getTop5Stocks().map((s) => ({
      watch_rank: s.watch_rank,
      ticker: s.ticker,
      futu_code: 'US.' + s.ticker.replace(/-/g, '.'),
      date: md,
      direction: 'LONG',
      entry_zone_low: Number(s.support.toFixed(2)),
      entry_zone_high: Number(s.price.toFixed(2)),
      support: Number(s.support.toFixed(2)),
      resistance: Number(s.resistance.toFixed(2)),
      stop_loss: Number(s.stop_loss.toFixed(2)),
      stop_limit_price: Number(s.stop_limit_price.toFixed(2)),
      trailing_stop_pct: Number(s.trailing_stop_pct.toFixed(1)),
      rr_ratio: Number(s.rr_ratio.toFixed(1)),
      score: Number(s.score.toFixed(2)),
      acc_dist: s.acc_dist,
      setup_tag: s.setup_tag,
      sector: s.sector,
      market_regime: regime,
      allow_new_entries: allow,
    }));
  }

  function triggerDownload(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function exportTop5(format) {
    const rows = buildExportRows();
    if (rows.length === 0) {
      showToast('今日無可匯出的 Top 5 訊號', 'warn');
      return;
    }
    const md = state.payloadMeta.market_date || 'latest';
    if (format === 'json') {
      const payload = {
        schema_version: '2.1',
        exported_at: new Date().toISOString(),
        market_date: md,
        market_regime: (state.market && state.market.regime) || 'half',
        allow_new_entries: !!(state.market && (state.market.regime === 'open' || state.market.regime === 'half')),
        signals: rows,
      };
      triggerDownload(`top5_signals_${md}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
      showToast(`已匯出 JSON（${rows.length} 筆訊號）`, 'ok');
    } else {
      const cols = [
        'watch_rank', 'ticker', 'futu_code', 'date', 'direction',
        'entry_zone_low', 'entry_zone_high', 'support', 'resistance',
        'stop_loss', 'stop_limit_price', 'trailing_stop_pct', 'rr_ratio',
        'score', 'acc_dist', 'setup_tag', 'sector', 'market_regime', 'allow_new_entries',
      ];
      const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = [cols.join(',')];
      rows.forEach((r) => lines.push(cols.map((c) => csvCell(r[c])).join(',')));
      triggerDownload(`top5_signals_${md}.csv`, '\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8');
      showToast(`已匯出 CSV（${rows.length} 筆訊號）`, 'ok');
    }
  }

  // --- Sector Rotation Visualization (Treemap + Quadrant Scatter) ---
  function getActiveSectorData() {
    if (state.sectorSource === 'gics' && state.gicsRotation.length > 0) {
      return { list: state.gicsRotation, mode: 'gics', exact: true };
    }
    if (state.sectorSource === 'gics' && state.stocks.some((s) => s.gics_sector)) {
      return { list: aggregateSectorsFromStocks('gics_sector'), mode: 'gics', exact: true };
    }
    // Honest fallback: use theme rotation from payload or exclude small theme overlays if GICS toggle selected on v2.0 JSON
    if (state.sectorSource === 'gics') {
      const gicsOnly = state.sectorRotation.filter((s) => !THEME_NAMES.has(s.sector));
      if (gicsOnly.length >= 6) {
        return { list: gicsOnly, mode: 'gics_partial', exact: false };
      }
    }
    return { list: state.sectorRotation, mode: 'theme', exact: true };
  }

  function aggregateSectorsFromStocks(field) {
    const map = new Map();
    state.stocks.forEach((s) => {
      const key = s[field] || s.sector || '綜合 / 其他';
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(s);
    });
    return [...map.entries()].map(([sector, members]) => {
      const n = members.length;
      const avg_change = Number((members.reduce((a, m) => a + m.daily_change, 0) / n).toFixed(2));
      const ab_pct = Number(((members.filter((m) => m.acc_dist === 'A' || m.acc_dist === 'B').length / n) * 100).toFixed(1));
      const above_20ma_pct = Number(((members.filter((m) => m.d20 >= 0).length / n) * 100).toFixed(1));
      return { sector, count: n, avg_change, ab_pct, above_20ma_pct };
    }).sort((a, b) => b.avg_change - a.avg_change);
  }

  function heatmapTileColor(chg) {
    const intensity = Math.min(1, Math.abs(chg) / 2.2);
    const isUp = chg >= 0;
    const isHk = state.colorConv === 'hk';
    const green = (!isHk && isUp) || (isHk && !isUp);
    if (Math.abs(chg) < 0.08) return 'rgba(51, 65, 85, 0.85)';
    if (green) {
      const alpha = 0.28 + intensity * 0.56;
      return `rgba(16, 185, 129, ${alpha.toFixed(2)})`;
    }
    const alpha = 0.28 + intensity * 0.56;
    return `rgba(244, 63, 94, ${alpha.toFixed(2)})`;
  }

  // Binary slice treemap layout (deterministic, responsive, clean aspect ratios)
  function layoutTreemap(items, x, y, w, h, out) {
    if (items.length === 0) return;
    if (items.length === 1) {
      out.push({ item: items[0], x, y, w, h });
      return;
    }
    const total = items.reduce((s, it) => s + it._weight, 0) || 1;
    let acc = 0;
    let splitIdx = 1;
    for (let i = 0; i < items.length - 1; i++) {
      acc += items[i]._weight;
      splitIdx = i + 1;
      if (acc >= total / 2) break;
    }
    const left = items.slice(0, splitIdx);
    const right = items.slice(splitIdx);
    const leftSum = left.reduce((s, it) => s + it._weight, 0);
    const ratio = leftSum / total;
    if (w >= h) {
      const lw = w * ratio;
      layoutTreemap(left, x, y, lw, h, out);
      layoutTreemap(right, x + lw, y, w - lw, h, out);
    } else {
      const lh = h * ratio;
      layoutTreemap(left, x, y, w, lh, out);
      layoutTreemap(right, x, y + lh, w, h - lh, out);
    }
  }

  function showVizTooltip(e, s, extraAxisText = '') {
    const tip = el('viz-tooltip');
    if (!tip) return;
    const chgCls = s.avg_change >= 0 ? 'up' : 'down';
    tip.innerHTML = `
      <div class="viz-tooltip-title">
        <span>${escapeHtml(s.sector)}</span>
        <span class="num ${chgCls}">${fmtPct(s.avg_change, 2)}</span>
      </div>
      <div class="viz-tooltip-row"><span>成分股數</span><strong class="num">${s.count} 隻</strong></div>
      <div class="viz-tooltip-row"><span>A/B 吸籌比例</span><strong class="num">${s.ab_pct ?? '—'}%</strong></div>
      <div class="viz-tooltip-row"><span>高於 20MA</span><strong class="num">${s.above_20ma_pct ?? '—'}%</strong></div>
      ${s.rs_vs_spy_20d != null ? `<div class="viz-tooltip-row"><span>20日 RS vs SPY</span><strong class="num">${fmtPct(s.rs_vs_spy_20d, 2)}</strong></div>` : ''}
      ${s.momentum_5d != null ? `<div class="viz-tooltip-row"><span>5日動能</span><strong class="num">${fmtPct(s.momentum_5d, 2)}</strong></div>` : ''}
      ${extraAxisText ? `<div class="viz-tooltip-row"><span>點擊操作</span><strong>篩選主表</strong></div>` : ''}
    `;
    tip.classList.remove('hidden');
    const pad = 12;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = e.clientX + pad;
    let top = e.clientY + pad;
    if (left + 195 > vw) left = e.clientX - 195;
    if (top + 140 > vh) top = e.clientY - 135;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.max(8, top)}px`;
  }

  function hideVizTooltip() {
    const tip = el('viz-tooltip');
    if (tip) tip.classList.add('hidden');
  }

  function filterBySectorFromViz(sectorName) {
    if (state.filters.sector.length === 1 && state.filters.sector[0] === sectorName) {
      state.filters.sector = [];
      showToast('已清除板塊篩選', 'ok');
    } else {
      state.filters.sector = [sectorName];
      if (state.filters.gateMode === 'portfolio' || state.filters.gateMode === 'history') {
        state.filters.gateMode = 'all';
      }
      showToast(`已篩選板塊：${sectorName}`, 'ok');
    }
    saveJson(STORAGE_KEYS.filters, state.filters);
    renderSectorButtons();
    syncTabButtons();
    renderSectorViz();
    applyFiltersAndRender();
  }

  function renderSectorViz() {
    const { list, mode } = getActiveSectorData();
    const treemapEl = el('treemap-stage');
    const quadEl = el('quadrant-stage');
    const badge = el('sector-mode-badge');
    const sub = el('sector-subtitle-text');
    const legendL = el('sector-legend-left');
    const hint = el('sector-active-filter-hint');

    if (!treemapEl || !quadEl) return;

    el('sec-source-gics')?.classList.toggle('active', state.sectorSource === 'gics');
    el('sec-source-theme')?.classList.toggle('active', state.sectorSource === 'theme');
    el('sec-viz-treemap')?.classList.toggle('active', state.sectorViz === 'treemap');
    el('sec-viz-quadrant')?.classList.toggle('active', state.sectorViz === 'quadrant');

    treemapEl.classList.toggle('hidden', state.sectorViz !== 'treemap');
    quadEl.classList.toggle('hidden', state.sectorViz !== 'quadrant');

    if (hint) {
      hint.innerHTML = state.filters.sector.length > 0
        ? `已選篩選：<strong>${escapeHtml(state.filters.sector.join('、'))}</strong>`
        : '提示：點擊板塊方塊／氣泡即可連動篩選主表';
    }

    if (!list || list.length === 0) {
      treemapEl.innerHTML = `<div class="empty-state"><strong>暫無板塊數據</strong></div>`;
      quadEl.innerHTML = `<div class="empty-state"><strong>暫無板塊數據</strong></div>`;
      return;
    }

    if (state.sectorViz === 'treemap') {
      if (badge) badge.textContent = 'Heatmap';
      if (sub) sub.textContent = '面積依成分股數量排列，顏色反映當日平均升跌幅；支援一鍵連動主表篩選。';
      const sorted = [...list].sort((a, b) => b.count - a.count).map((s) => ({ ...s, _weight: Math.max(4, s.count) }));
      const rects = [];
      layoutTreemap(sorted, 0, 0, 100, 100, rects);
      treemapEl.innerHTML = rects.map(({ item, x, y, w, h }) => {
        const selected = state.filters.sector.includes(item.sector);
        const bg = heatmapTileColor(num(item.avg_change, 0));
        const showSub = w >= 12 && h >= 28;
        return `
          <div class="treemap-tile ${selected ? 'is-selected' : ''}"
               style="left:${x.toFixed(2)}%; top:${y.toFixed(2)}%; width:${w.toFixed(2)}%; height:${h.toFixed(2)}%; background:${bg};"
               data-sector-tile="${escapeHtml(item.sector)}" role="button" tabindex="0"
               aria-label="${escapeHtml(item.sector)} ${fmtPct(item.avg_change, 2)}">
            <span class="treemap-name">${escapeHtml(item.sector)}</span>
            ${h >= 12 ? `<span class="treemap-val">${fmtPct(item.avg_change, 2)}</span>` : ''}
            ${showSub ? `<span class="treemap-sub">${item.count} 隻 · A/B ${item.ab_pct ?? 0}%</span>` : ''}
          </div>`;
      }).join('');

      treemapEl.querySelectorAll('[data-sector-tile]').forEach((tile) => {
        const secName = tile.getAttribute('data-sector-tile');
        const obj = list.find((it) => it.sector === secName);
        tile.addEventListener('mouseenter', (e) => obj && showVizTooltip(e, obj, 'click'));
        tile.addEventListener('mousemove', (e) => obj && showVizTooltip(e, obj, 'click'));
        tile.addEventListener('mouseleave', hideVizTooltip);
        tile.addEventListener('click', () => filterBySectorFromViz(secName));
      });
    } else {
      if (badge) badge.textContent = 'RS × 動能四象限';
      const hasTrueRS = list.every((s) => typeof s.rs_vs_spy_20d === 'number' && typeof s.momentum_5d === 'number');
      if (sub) {
        sub.textContent = hasTrueRS
          ? '橫軸：相對強弱（20日 RS vs SPY）；縱軸：5日動能；氣泡大小代表板塊股數。'
          : '橫軸：高於 20MA 比例（相對 50% 基準）；縱軸：當日平均升跌幅；將於下次排程升級為 20日 RS × 5日動能。';
      }
      const xVals = list.map((s) => hasTrueRS ? s.rs_vs_spy_20d : (num(s.above_20ma_pct, 50) - 50));
      const yVals = list.map((s) => hasTrueRS ? s.momentum_5d : num(s.avg_change, 0));
      const xMaxAbs = Math.max(10, ...xVals.map(Math.abs)) * 1.26;
      const yMaxAbs = Math.max(1.2, ...yVals.map(Math.abs)) * 1.42;

      const W = 720, H = 290;
      const padL = 44, padR = 26, padT = 30, padB = 34;
      const plotW = W - padL - padR;
      const plotH = H - padT - padB;
      const cx = padL + plotW / 2;
      const cy = padT + plotH / 2;
      const mapX = (v) => cx + (v / xMaxAbs) * (plotW / 2);
      const mapY = (v) => cy - (v / yMaxAbs) * (plotH / 2);

      // Compute bubble positions and flip/nudge labels to avoid overlaps
      const nodes = list.map((s, idx) => {
        const xv = xVals[idx];
        const yv = yVals[idx];
        const px = mapX(xv);
        const py = mapY(yv);
        const r = Math.max(7, Math.min(18, 5 + Math.sqrt(s.count) * 1.35));
        const label = s.sector.slice(0, 5);
        return { s, xv, yv, px, py, r, label, ly: py - r - 4, anchor: 'middle' };
      });
      const placed = [];
      nodes.forEach((n) => {
        if (n.ly < padT + 22) n.ly = n.py + n.r + 12;
        if (n.px > W - padR - 36) n.anchor = 'end';
        else if (n.px < padL + 36) n.anchor = 'start';
        for (const p of placed) {
          if (Math.abs(p.px - n.px) < 48 && Math.abs(p.ly - n.ly) < 13) {
            const below = n.py + n.r + 12;
            if (Math.abs(p.ly - below) >= 13 && below < H - padB - 4) {
              n.ly = below;
            } else {
              n.ly = Math.max(padT + 22, Math.min(H - padB - 6, n.ly - 13));
            }
          }
        }
        placed.push(n);
      });

      const bubbles = nodes.map((n) => {
        const selected = state.filters.sector.includes(n.s.sector);
        const color = (n.xv >= 0 && n.yv >= 0) ? cssVar('--up')
          : (n.xv < 0 && n.yv < 0) ? cssVar('--down')
          : (n.xv < 0 && n.yv >= 0) ? '#38BDF8'
          : '#F59E0B';
        return `
          <g class="quad-node" data-sector-node="${escapeHtml(n.s.sector)}" style="cursor:pointer;">
            <circle cx="${n.px.toFixed(1)}" cy="${n.py.toFixed(1)}" r="${n.r.toFixed(1)}"
                    fill="${color}" fill-opacity="${selected ? 0.9 : 0.62}"
                    stroke="${selected ? '#FFFFFF' : color}" stroke-width="${selected ? 2.5 : 1.2}"/>
            <text x="${n.px.toFixed(1)}" y="${n.ly.toFixed(1)}" text-anchor="${n.anchor}"
                  fill="var(--text-primary)" font-size="9.5" font-weight="600">${escapeHtml(n.label)}</text>
          </g>`;
      }).join('');

      quadEl.innerHTML = `
        <svg class="quadrant-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
          <rect x="${cx}" y="${padT}" width="${plotW / 2}" height="${plotH / 2}" fill="var(--up)" fill-opacity="0.06"/>
          <rect x="${padL}" y="${cy}" width="${plotW / 2}" height="${plotH / 2}" fill="var(--down)" fill-opacity="0.06"/>
          <rect x="${padL}" y="${padT}" width="${plotW / 2}" height="${plotH / 2}" fill="#38BDF8" fill-opacity="0.04"/>
          <rect x="${cx}" y="${cy}" width="${plotW / 2}" height="${plotH / 2}" fill="#F59E0B" fill-opacity="0.04"/>

          <line x1="${padL}" y1="${cy}" x2="${W - padR}" y2="${cy}" stroke="var(--border-strong)" stroke-dasharray="4 4"/>
          <line x1="${cx}" y1="${padT}" x2="${cx}" y2="${H - padB}" stroke="var(--border-strong)" stroke-dasharray="4 4"/>

          <text x="${W - padR - 6}" y="${padT - 8}" text-anchor="end" fill="var(--up-text)" font-size="10.5" font-weight="700">領漲 Leading</text>
          <text x="${padL + 6}" y="${padT - 8}" text-anchor="start" fill="#38BDF8" font-size="10.5" font-weight="700">轉強 Improving</text>
          <text x="${W - padR - 6}" y="${H - padB + 14}" text-anchor="end" fill="#FBBF24" font-size="10" font-weight="700">轉弱 Weakening</text>
          <text x="${padL + 6}" y="${H - padB + 14}" text-anchor="start" fill="var(--down-text)" font-size="10" font-weight="700">落後 Lagging</text>

          <text x="${cx}" y="${H - 7}" text-anchor="middle" fill="var(--text-muted)" font-size="10">${hasTrueRS ? '20日 RS vs SPY (%)' : '高於 20MA % − 50% 基準'}</text>
          <text x="14" y="${cy}" text-anchor="middle" fill="var(--text-muted)" font-size="10" transform="rotate(-90 14 ${cy})">${hasTrueRS ? '5日動能 (%)' : '當日平均升跌 (%)'}</text>
          ${bubbles}
        </svg>`;

      quadEl.querySelectorAll('[data-sector-node]').forEach((node) => {
        const secName = node.getAttribute('data-sector-node');
        const obj = list.find((it) => it.sector === secName);
        node.addEventListener('mouseenter', (e) => obj && showVizTooltip(e, obj, 'click'));
        node.addEventListener('mousemove', (e) => obj && showVizTooltip(e, obj, 'click'));
        node.addEventListener('mouseleave', hideVizTooltip);
        node.addEventListener('click', () => filterBySectorFromViz(secName));
      });
    }

    if (legendL) {
      legendL.textContent = mode === 'gics_partial'
        ? '提示：現有舊版 JSON 為混合分類，已暫隱藏主題疊加板塊；下次排程更新後將輸出純官方 GICS 11 板塊。'
        : `共 ${list.length} 個板塊 · 依 ${state.colorConv === 'us' ? '美股（綠升紅跌）' : '港股（紅升綠跌）'} 配色`;
    }
  }

  // --- Filtering, Sorting, Table & Card Rendering ---
  function getFilteredData() {
    const f = state.filters;
    const q = (f.search || '').trim().toUpperCase();
    return state.stocks.filter((s) => {
      if (f.gateMode === 'recommended' && s.watch_rank === null) return false;
      if (f.gateMode === 'eligible' && !s.eligible) return false;
      if (f.gateMode === 'watchlist' && !state.watchlist.includes(s.ticker)) return false;
      if (q && !s.ticker.toUpperCase().includes(q) && !s.name.toUpperCase().includes(q)) return false;
      if (f.sector.length > 0 && !f.sector.includes(s.sector) && !f.sector.includes(s.gics_sector)) return false;
      if (f.accdist.length > 0 && !f.accdist.includes(s.acc_dist)) return false;
      if (f.pos.length > 0 && !f.pos.includes(s.position)) return false;
      if (f.cat.length > 0 && !f.cat.includes(s.category)) return false;
      return true;
    });
  }

  function sortData(arr) {
    const { key, asc } = state.sort;
    const chipRank = { A: 0, B: 1, C: 2, D: 3, E: 4 };
    arr.sort((a, b) => {
      if (key === 'acc_dist') {
        const diff = (chipRank[a.acc_dist] ?? 9) - (chipRank[b.acc_dist] ?? 9);
        return asc ? diff : -diff;
      }
      const va = a[key];
      const vb = b[key];
      const aNull = va === null || va === undefined || va === '';
      const bNull = vb === null || vb === undefined || vb === '';
      if (aNull && bNull) return a.ticker.localeCompare(b.ticker);
      if (aNull) return 1;
      if (bNull) return -1;
      if (typeof va === 'number' && typeof vb === 'number') {
        return asc ? va - vb : vb - va;
      }
      const cmp = String(va).localeCompare(String(vb));
      return asc ? cmp : -cmp;
    });
    return arr;
  }

  function updateSortHeaders() {
    document.querySelectorAll('.screener-table thead th.sortable').forEach((th) => {
      const k = th.dataset.sort;
      const isSorted = state.sort.key === k;
      th.classList.toggle('is-sorted', isSorted);
      const ind = th.querySelector('.sort-ind');
      if (ind) ind.textContent = isSorted ? (state.sort.asc ? '↑' : '↓') : '↕';
    });
  }

  function applyFiltersAndRender() {
    const filtered = sortData(getFilteredData());
    el('count-display').textContent = String(filtered.length);
    el('count-total').textContent = String(state.stocks.length);
    updateSortHeaders();
    updateFilterDot();
    renderTable(filtered);
    renderCards(filtered);
  }

  function renderTable(data) {
    const tbody = el('table-body');
    if (!tbody) return;
    if (data.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8">
        <div class="empty-state">
          <strong>沒有符合篩選條件的股票</strong>
          <span>請嘗試調整搜尋關鍵字、板塊或籌碼篩選條件。</span>
          <button class="ctrl-btn" type="button" data-action="reset-filters">↺ 重設篩選條件</button>
        </div>
      </td></tr>`;
      return;
    }

    tbody.innerHTML = data.map((s) => {
      const watched = state.watchlist.includes(s.ticker);
      const held = state.portfolio.some((p) => p.ticker === s.ticker);
      const recBadge = s.watch_rank !== null ? `<span class="rank-pill">#${s.watch_rank}</span> ` : '';
      const rrPct = Math.min(100, Math.max(0, (s.rr_ratio / 4.0) * 100));
      const scorePct = Math.min(100, Math.max(0, ((s.score + 15) / 40) * 100));
      const scoreColor = s.score >= 12 ? '#10B981' : (s.score >= 0 ? '#38BDF8' : '#F43F5E');
      const subText = s.name && s.name !== s.ticker ? `${s.name}` : s.sector;

      return `
        <tr data-open-ticker="${escapeHtml(s.ticker)}">
          <td class="sticky-ticker">
            <div class="ticker-cell">
              <button class="star-btn ${watched ? 'watched' : ''}" type="button" data-watch-ticker="${escapeHtml(s.ticker)}" title="${watched ? '移除自選' : '加入自選'}" aria-label="自選 ${escapeHtml(s.ticker)}">${watched ? '★' : '☆'}</button>
              <div class="ticker-info">
                <div class="ticker-top">
                  <span class="ticker-sym">${escapeHtml(s.ticker)}</span>
                  <span class="ticker-rank">#${s.rank}</span>
                  ${held ? '<span class="event-chip" style="background:var(--sky-soft);color:var(--sky);border:1px solid var(--sky-border);" title="已加入私密持倉">持倉</span>' : ''}
                  ${eventBadgeHtml(s, true)}
                </div>
                <span class="ticker-sub">${escapeHtml(subText)}</span>
              </div>
              <button class="copy-ticker-btn" type="button" data-copy-ticker="${escapeHtml(s.ticker)}" title="複製 ${escapeHtml(s.ticker)}" aria-label="複製 ${escapeHtml(s.ticker)}">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              </button>
            </div>
          </td>
          <td>${recBadge}<span class="setup-chip ${setupChipClass(s.setup_tag)}">${escapeHtml(s.setup_tag)}</span></td>
          <td class="ta-right num" style="font-weight:700;">${fmtPrice(s.price)}</td>
          <td class="ta-right">${changePillHtml(s.daily_change)}</td>
          <td class="ta-center">${sparklineHtml(s.sparkline_20)}</td>
          <td class="ta-center"><span class="ad-badge ad-${s.acc_dist}">${s.acc_dist}</span></td>
          <td class="ta-right">
            <div class="rr-cell">
              <span class="inline-meter"><span class="inline-meter-fill" style="width:${rrPct.toFixed(0)}%; background:${s.rr_ratio >= 2.0 ? '#10B981' : (s.rr_ratio >= 1.8 ? '#F59E0B' : '#64748B')};"></span></span>
              <span class="num" style="font-weight:700; min-width:34px; color:${s.rr_ratio >= 2.0 ? 'var(--emerald)' : (s.rr_ratio >= 1.8 ? 'var(--amber-text)' : 'var(--text-muted)')};">${s.rr_ratio.toFixed(1)}</span>
            </div>
          </td>
          <td class="ta-right">
            <div class="score-cell">
              <span class="inline-meter"><span class="inline-meter-fill" style="width:${scorePct.toFixed(0)}%; background:${scoreColor};"></span></span>
              <span class="num" style="font-weight:700; min-width:42px; color:${s.score >= 10 ? 'var(--emerald)' : (s.score < 0 ? 'var(--coral)' : 'var(--text-primary)')};">${s.score.toFixed(2)}</span>
            </div>
          </td>
        </tr>`;
    }).join('');
  }

  function renderCards(data) {
    const list = el('card-list');
    if (!list) return;
    if (data.length === 0) {
      list.innerHTML = `<div class="panel empty-state" style="grid-column:1/-1;">
        <strong>沒有符合篩選條件的股票</strong>
        <span>請嘗試調整搜尋關鍵字或重設條件。</span>
        <button class="ctrl-btn" type="button" data-action="reset-filters">↺ 重設篩選條件</button>
      </div>`;
      return;
    }

    list.innerHTML = data.map((s) => {
      const watched = state.watchlist.includes(s.ticker);
      return `
        <article class="stock-card" data-open-ticker="${escapeHtml(s.ticker)}">
          <div class="stock-card-top">
            <div style="display:flex; align-items:center; gap:6px; min-width:0;">
              <button class="star-btn ${watched ? 'watched' : ''}" type="button" data-watch-ticker="${escapeHtml(s.ticker)}" aria-label="自選">${watched ? '★' : '☆'}</button>
              <span class="ticker-sym" style="font-size:14px;">${escapeHtml(s.ticker)}</span>
              <span class="ticker-rank">#${s.rank}</span>
              <button class="copy-ticker-btn" type="button" data-copy-ticker="${escapeHtml(s.ticker)}" aria-label="複製 ${escapeHtml(s.ticker)}">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              </button>
            </div>
            <div style="display:flex; align-items:center; gap:6px;">
              <span class="num" style="font-weight:700; font-size:13px;">${fmtPrice(s.price)}</span>
              ${changePillHtml(s.daily_change)}
            </div>
          </div>
          <div class="stock-card-mid">
            <div class="stock-card-tags">
              <span class="ad-badge ad-${s.acc_dist}" style="width:20px; height:19px; font-size:10px;">${s.acc_dist}</span>
              ${s.watch_rank !== null ? `<span class="rank-pill">#${s.watch_rank}</span>` : ''}
              <span class="setup-chip ${setupChipClass(s.setup_tag)}">${escapeHtml(s.setup_tag)}</span>
              ${eventBadgeHtml(s, true)}
            </div>
            ${sparklineHtml(s.sparkline_20, 72, 22)}
          </div>
          <div class="stock-card-metrics">
            <div><span>D20</span><strong class="${s.d20 >= 0 ? 'up' : 'down'}">${fmtPct(s.d20, 1)}</strong></div>
            <div><span>D200</span><strong class="${s.d200 >= 0 ? 'up' : 'down'}">${fmtPct(s.d200, 1)}</strong></div>
            <div><span>R/R</span><strong style="color:var(--amber-text);">${s.rr_ratio.toFixed(1)}:1</strong></div>
            <div><span>評分</span><strong style="color:${s.score >= 10 ? 'var(--emerald)' : (s.score < 0 ? 'var(--coral)' : 'var(--text-primary)')};">${s.score.toFixed(1)}</strong></div>
          </div>
        </article>`;
    }).join('');
  }

  function renderSectorButtons() {
    const box = el('filter-sector');
    if (!box) return;
    const counts = new Map();
    state.stocks.forEach((s) => {
      counts.set(s.sector, (counts.get(s.sector) || 0) + 1);
    });
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const allActive = state.filters.sector.length === 0;
    let html = `<button class="filter-chip ${allActive ? 'active' : ''}" data-group="sector" data-val="__ALL__" type="button">全部</button>`;
    sorted.forEach(([sec, cnt]) => {
      const on = state.filters.sector.includes(sec);
      html += `<button class="filter-chip ${on ? 'active' : ''}" data-group="sector" data-val="${escapeHtml(sec)}" type="button">${escapeHtml(sec)} (${cnt})</button>`;
    });
    box.innerHTML = html;
  }

  function syncFilterChipStates() {
    ['accdist', 'pos', 'cat'].forEach((grp) => {
      document.querySelectorAll(`.filter-chip[data-group="${grp}"]`).forEach((btn) => {
        btn.classList.toggle('active', state.filters[grp].includes(btn.dataset.val));
      });
    });
    renderSectorButtons();
  }

  function updateFilterDot() {
    const has = state.filters.sector.length > 0
      || state.filters.accdist.length > 0
      || state.filters.pos.length > 0
      || state.filters.cat.length > 0;
    el('filter-active-dot')?.classList.toggle('hidden', !has);
  }

  function syncTabButtons() {
    const mode = state.filters.gateMode;
    const map = {
      all: 'tab-all',
      recommended: 'tab-recommended',
      eligible: 'tab-eligible',
      watchlist: 'tab-watchlist',
      portfolio: 'tab-portfolio',
      history: 'tab-history',
    };
    Object.entries(map).forEach(([k, id]) => {
      const btn = el(id);
      if (!btn) return;
      btn.classList.toggle('active', mode === k && k !== 'watchlist');
      btn.classList.toggle('watchlist-active', mode === 'watchlist' && k === 'watchlist');
    });
    el('m-nav-watchlist')?.classList.toggle('active', mode === 'watchlist');

    const isPf = mode === 'portfolio';
    const isHist = mode === 'history';
    el('portfolio-panel')?.classList.toggle('hidden', !isPf);
    el('history-panel')?.classList.toggle('hidden', !isHist);
    el('table-view')?.classList.toggle('hidden', isPf || isHist || state.viewMode !== 'table');
    el('card-view')?.classList.toggle('hidden', isPf || isHist || state.viewMode !== 'card');

    el('view-table-btn')?.classList.toggle('active', state.viewMode === 'table');
    el('view-card-btn')?.classList.toggle('active', state.viewMode === 'card');

    if (isPf) renderPortfolioPanel();
    if (isHist) renderHistoryPanel();
  }

  function updateCounts() {
    el('count-all').textContent = String(state.stocks.length);
    el('count-recommended').textContent = String(getTop5Stocks().length);
    el('count-eligible').textContent = String(state.stocks.filter((s) => s.eligible).length);
    el('count-watchlist').textContent = String(state.watchlist.length);
    el('count-portfolio').textContent = String(state.portfolio.length);
  }

  function toggleWatchlist(ticker) {
    if (state.watchlist.includes(ticker)) {
      state.watchlist = state.watchlist.filter((t) => t !== ticker);
      showToast(`已從自選移除 ${ticker}`, 'ok');
    } else {
      state.watchlist.push(ticker);
      showToast(`已加入自選 ${ticker}`, 'ok');
    }
    saveJson(STORAGE_KEYS.watchlist, state.watchlist);
    updateCounts();
    applyFiltersAndRender();
    if (state.activeDrawerStock && state.activeDrawerStock.ticker === ticker) {
      updateDrawerWatchBtn(ticker);
    }
  }

  function resetAllFilters() {
    state.filters = { gateMode: 'all', sector: [], accdist: [], pos: [], cat: [], search: '' };
    state.sort = { key: 'score', asc: false };
    saveJson(STORAGE_KEYS.filters, state.filters);
    saveJson(STORAGE_KEYS.sort, state.sort);
    const si = el('search-input');
    if (si) si.value = '';
    el('search-clear-btn')?.classList.add('hidden');
    syncFilterChipStates();
    syncTabButtons();
    renderSectorViz();
    applyFiltersAndRender();
    showToast('已重設所有篩選與排序', 'ok');
  }

  // --- Private Portfolio (localStorage) ---
  function upsertPortfolio(ticker, cost, shares, note) {
    const sym = String(ticker || '').trim().toUpperCase();
    const costNum = Number(cost);
    if (!sym || !Number.isFinite(costNum) || costNum <= 0) return false;
    const sharesNum = Number(shares) > 0 ? Math.floor(Number(shares)) : 0;
    const entry = { ticker: sym, cost: Number(costNum.toFixed(2)), shares: sharesNum, note: String(note || '').trim() };
    const idx = state.portfolio.findIndex((p) => p.ticker === sym);
    if (idx >= 0) state.portfolio[idx] = entry;
    else state.portfolio.push(entry);
    saveJson(STORAGE_KEYS.portfolio, state.portfolio);
    updateCounts();
    return true;
  }

  function renderPortfolioPanel() {
    const box = el('portfolio-list');
    if (!box) return;
    if (state.portfolio.length === 0) {
      box.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">
        <strong>暫未加入任何持倉</strong>
        <span>請於上方表單新增，或在個股詳情抽屜點擊「記持倉」。</span>
      </div>`;
      return;
    }

    box.innerHTML = state.portfolio.map((pf) => {
      const s = state.stocks.find((x) => x.ticker === pf.ticker);
      const cur = s ? s.price : null;
      const pnlPct = cur ? ((cur - pf.cost) / pf.cost) * 100 : null;
      const pnlAmt = cur && pf.shares > 0 ? (cur - pf.cost) * pf.shares : null;
      const riskUnit = s ? Math.max(pf.cost - s.stop_loss, pf.cost * 0.04) : pf.cost * 0.05;
      const rMult = cur ? (cur - pf.cost) / riskUnit : null;

      const alerts = [];
      if (s) {
        if (s.d20 < 0) alerts.push(`<span class="event-chip event-block">跌穿 20MA (${fmtPct(s.d20, 1)})</span>`);
        if (s.d50 < 0) alerts.push(`<span class="event-chip event-block">跌穿 50MA (${fmtPct(s.d50, 1)})</span>`);
        if (s.acc_dist === 'D' || s.acc_dist === 'E') alerts.push(`<span class="event-chip event-soon">籌碼 ${s.acc_dist} 派發</span>`);
        if (s.event === 'Block' || s.event === 'Soon') alerts.push(eventBadgeHtml(s));
        if (rMult !== null && rMult >= 2.0) {
          alerts.push(`<span class="section-tag ok">浮盈 +${rMult.toFixed(1)}R · 可推至保本 ${fmtPrice(pf.cost)}</span>`);
        } else if (rMult !== null && rMult >= 1.0) {
          alerts.push(`<span class="section-tag">可開追蹤止蝕 ${s.trailing_stop_pct}%</span>`);
        }
        if (alerts.length === 0) alerts.push(`<span class="section-tag ok">趨勢健康，續抱觀察</span>`);
      } else {
        alerts.push(`<span class="section-tag">非標普 500 成分股</span>`);
      }

      const pnlCls = pnlPct === null ? 'muted' : (pnlPct >= 0 ? 'up' : 'down');
      return `
        <div class="pf-card">
          <div style="display:flex; justify-content:space-between; gap:8px;">
            <div>
              <div style="display:flex; align-items:center; gap:6px;">
                <strong class="mono" style="font-size:15px;">${escapeHtml(pf.ticker)}</strong>
                ${pf.note ? `<span class="section-tag">${escapeHtml(pf.note)}</span>` : ''}
                ${s ? `<span class="ad-badge ad-${s.acc_dist}" style="width:20px; height:19px; font-size:10px;">${s.acc_dist}</span>` : ''}
              </div>
              <div class="num muted" style="font-size:11px; margin-top:2px;">
                成本 ${fmtPrice(pf.cost)}${pf.shares > 0 ? ` · ${pf.shares} 股` : ''}${cur ? ` → 現價 ${fmtPrice(cur)}` : ''}
              </div>
            </div>
            <div class="num" style="text-align:right;">
              <div class="${pnlCls}" style="font-size:14px; font-weight:800;">${pnlPct !== null ? fmtPct(pnlPct, 2) : '—'}</div>
              ${pnlAmt !== null ? `<div class="${pnlCls}" style="font-size:10.5px;">${pnlAmt >= 0 ? '+' : ''}$${Math.round(pnlAmt).toLocaleString()}</div>` : ''}
            </div>
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:4px;">${alerts.join('')}</div>
          <div style="display:flex; justify-content:space-between; align-items:center; border-top:1px solid var(--border); padding-top:7px;">
            <div style="display:flex; gap:6px;">
              ${s ? `<button class="ctrl-btn" type="button" data-open-ticker="${escapeHtml(pf.ticker)}">檢視詳情</button>` : ''}
              <a class="ctrl-btn" href="futunn://stock?symbol=US.${encodeURIComponent(pf.ticker)}">富途</a>
            </div>
            <button class="ctrl-btn" type="button" data-remove-pf="${escapeHtml(pf.ticker)}" style="color:var(--coral);">移除</button>
          </div>
        </div>`;
    }).join('');
  }

  // --- History Picks Panel ---
  function renderHistoryPanel() {
    const sumGrid = el('history-summary-grid');
    const setupBox = el('history-setup-breakdown');
    const tbody = el('history-table-body');
    const upd = el('history-updated-label');
    if (!tbody) return;

    const hd = state.historyData;
    if (!hd || !Array.isArray(hd.records) || hd.records.length === 0) {
      if (sumGrid) sumGrid.innerHTML = '';
      if (setupBox) setupBox.innerHTML = '';
      tbody.innerHTML = `<tr><td colspan="8"><div class="empty-state"><strong>暫無歷史戰績記錄</strong><span>將於每日排程執行後自動累積。</span></div></td></tr>`;
      return;
    }

    const s = hd.summary || {};
    if (upd) upd.textContent = `更新至 ${hd.updated_at || '—'}`;
    if (sumGrid) {
      sumGrid.innerHTML = `
        <div class="hist-kpi-card"><span>已追蹤 / 總推薦</span><strong>${s.total_days || 0} 日 · ${s.total_picks || 0} 隻</strong></div>
        <div class="hist-kpi-card"><span>整體勝率 (≥1日)</span><strong style="color:var(--emerald);">${s.win_rate != null ? `${s.win_rate}%` : '累積中'}</strong></div>
        <div class="hist-kpi-card"><span>平均累計回報</span><strong class="${num(s.avg_return, 0) >= 0 ? 'up' : 'down'}">${s.avg_return != null ? fmtPct(s.avg_return, 2) : '累積中'}</strong></div>
        <div class="hist-kpi-card"><span>觸及目標 / 止蝕</span><strong style="color:var(--amber-text);">${s.target_hit_count || 0} / ${s.stop_hit_count || 0}</strong></div>`;
    }

    if (setupBox && s.by_setup) {
      const entries = Object.entries(s.by_setup);
      setupBox.innerHTML = entries.length > 0
        ? `<span class="muted" style="font-weight:700;">各形態勝率：</span>` + entries.map(([k, v]) =>
            `<span class="section-tag num">${escapeHtml(k)} <strong style="color:var(--emerald);">${v.win_rate}%</strong> (${fmtPct(v.avg_return, 2)})</span>`
          ).join('')
        : '';
    }

    const rows = [];
    hd.records.forEach((rec) => {
      (rec.picks || []).forEach((p) => {
        const ret = num(p.return_pct, 0);
        const retCls = ret > 0 ? 'up' : (ret < 0 ? 'down' : 'muted');
        const stBadge = p.status === 'TARGET_HIT'
          ? `<span class="section-tag ok">達目標</span>`
          : (p.status === 'STOP_HIT'
              ? `<span class="section-tag danger">觸止蝕</span>`
              : `<span class="section-tag">追蹤中</span>`);
        rows.push(`
          <tr data-open-ticker="${escapeHtml(p.ticker)}">
            <td class="num muted">${escapeHtml(rec.market_date)}</td>
            <td class="mono" style="font-weight:700;">${escapeHtml(p.ticker)}</td>
            <td>${escapeHtml(p.setup_tag || '—')}</td>
            <td class="ta-right num">${fmtPrice(p.entry_price)}</td>
            <td class="ta-right num">${fmtPrice(p.latest_price)}</td>
            <td class="ta-right num ${retCls}" style="font-weight:700;">${fmtPct(ret, 2)}</td>
            <td class="ta-right num muted">${p.days_held ?? 0}d</td>
            <td class="ta-center">${stBadge}</td>
          </tr>`);
      });
    });
    tbody.innerHTML = rows.join('');
  }

  // --- Slide-over Detail Drawer ---
  function destroyLwc() {
    if (state.lwcResizeObserver) {
      state.lwcResizeObserver.disconnect();
      state.lwcResizeObserver = null;
    }
    if (state.lwcChart) {
      try { state.lwcChart.remove(); } catch {}
      state.lwcChart = null;
    }
  }

  function buildSpyPseudoStock() {
    const m = state.market;
    if (!m || m.price == null) return null;
    const sma200 = num(m.sma200, m.price * 0.96);
    const support = Number(Math.min(m.price * 0.99, Math.max(sma200, num(m.sma50, sma200) < m.price ? num(m.sma50, sma200) : sma200)).toFixed(2));
    const stopLoss = Number((support * 0.98).toFixed(2));
    const resistance = Number((m.price * 1.05).toFixed(2));
    const risk = Math.max(m.price - stopLoss, 0.01);
    const reward = Math.max(resistance - m.price, 0.01);
    return {
      ticker: 'SPY',
      name: 'SPDR S&P 500 ETF Trust',
      price: num(m.price, 0),
      daily_change: num(m.daily_change_pct, 0),
      sector: '大市基準指數',
      gics_sector: '',
      acc_dist: 'C',
      setup_tag: `大市閘：${m.regime_label || '—'}`,
      filter_status: '—',
      support,
      stop_loss: stopLoss,
      stop_limit_price: Number((stopLoss * 0.996).toFixed(2)),
      resistance,
      rr_ratio: Number((reward / risk).toFixed(1)),
      atr14: Number((m.price * 0.012).toFixed(2)),
      atr_pct: 1.2,
      trailing_stop_pct: 2.0,
      trailing_stop_amt: Number((m.price * 0.02).toFixed(2)),
      d20: num(m.d20, 0),
      d50: m.d50 != null ? num(m.d50, 0) : null,
      d200: num(m.d200, 0),
      rsi: null,
      vol_ratio: null,
      dist_52w_high: null,
      dist_52w_low: null,
      event: 'Clear',
      event_date: '',
      days_to_earnings: null,
      is_pocket_pivot: false,
      is_vdu: false,
      is_smooth: false,
      rank: 0,
      score: 0,
    };
  }

  function updateDrawerWatchBtn(ticker) {
    const btn = el('drawer-watch-btn');
    if (!btn) return;
    const watched = state.watchlist.includes(ticker);
    btn.textContent = watched ? '★ 已自選' : '☆ 自選';
    btn.classList.toggle('active', watched);
  }

  function updateDrawerHeader(s) {
    el('drawer-ticker').textContent = s.ticker;
    el('drawer-price').textContent = fmtPrice(s.price);
    const chgEl = el('drawer-chg');
    chgEl.textContent = fmtPct(s.daily_change, 2);
    chgEl.className = `chg-pill ${s.daily_change > 0 ? 'is-up' : (s.daily_change < 0 ? 'is-down' : 'is-flat')}`;
    const adEl = el('drawer-ad');
    adEl.textContent = s.acc_dist;
    adEl.className = `ad-badge ad-${s.acc_dist}`;

    const evEl = el('drawer-event');
    if (s.event === 'Block' || s.event === 'Soon') {
      evEl.classList.remove('hidden');
      evEl.className = `event-chip ${s.event === 'Block' ? 'event-block' : 'event-soon'}`;
      evEl.textContent = s.days_to_earnings != null ? `${s.days_to_earnings}日業績 (${s.event_date})` : '臨近業績';
    } else {
      evEl.classList.add('hidden');
    }

    el('drawer-company').textContent = s.name && s.name !== s.ticker
      ? `${s.name} · ${s.sector}${s.gics_sector && s.gics_sector !== s.sector ? ` (${s.gics_sector})` : ''}`
      : s.sector;

    updateDrawerWatchBtn(s.ticker);
    el('drawer-futu-link').href = `futunn://stock?symbol=US.${encodeURIComponent(s.ticker.replace(/-/g, '.'))}`;
    el('drawer-tv-link').href = `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(s.ticker)}`;
  }

  function updateDrawerCalculator(s) {
    if (!s) return;
    const accIn = el('calc-account-input');
    const riskIn = el('calc-risk-input');
    if (accIn && document.activeElement !== accIn) accIn.value = String(state.calcAccount);
    if (riskIn && document.activeElement !== riskIn) riskIn.value = String(state.calcRiskPct);

    const riskDist = Math.max(s.price - s.stop_loss, 0.01);
    const rewardDist = Math.max(s.resistance - s.price, 0.01);
    const budget = Math.max(10, state.calcAccount * (state.calcRiskPct / 100));
    const shares = Math.max(0, Math.floor(budget / riskDist));
    const capital = shares * s.price;
    const allocPct = state.calcAccount > 0 ? (capital / state.calcAccount) * 100 : 0;
    const maxLoss = shares * riskDist;
    const estProfit = shares * rewardDist;

    el('calc-results').innerHTML = `
      <div class="calc-res-cell"><span>建議股數</span><strong style="color:var(--emerald);">${shares} 股</strong></div>
      <div class="calc-res-cell"><span>預計投入</span><strong>$${Math.round(capital).toLocaleString()} (${allocPct.toFixed(1)}%)</strong></div>
      <div class="calc-res-cell"><span>最大止蝕額</span><strong style="color:var(--coral);">−$${Math.round(maxLoss).toLocaleString()}</strong></div>
      <div class="calc-res-cell"><span>目標預計賺</span><strong style="color:var(--sky);">+$${Math.round(estProfit).toLocaleString()}</strong></div>`;

    el('calc-futu-line').textContent =
      `Stop Limit 觸發 ${fmtPrice(s.stop_loss)} / 限價 ${fmtPrice(s.stop_limit_price)} · Trailing Stop ${s.trailing_stop_pct}% ($${s.trailing_stop_amt.toFixed(2)}) · ATR14 $${s.atr14.toFixed(2)}`;
  }

  function renderPeerComparison(s) {
    const body = el('peer-table-body');
    const lbl = el('peer-sector-label');
    if (!body) return;
    if (s.ticker === 'SPY') {
      if (lbl) lbl.textContent = '基準指數';
      body.innerHTML = `<tr><td colspan="6" class="muted" style="text-align:center; padding:12px;">SPY 為大市基準 ETF，無個股同業排行。</td></tr>`;
      return;
    }
    const useGics = !!s.gics_sector;
    const secVal = useGics ? s.gics_sector : s.sector;
    if (lbl) lbl.textContent = secVal;

    const peers = state.stocks
      .filter((x) => (useGics ? x.gics_sector === secVal : x.sector === secVal))
      .sort((a, b) => b.score - a.score);
    const curIdx = peers.findIndex((p) => p.ticker === s.ticker);
    const pick = new Map();
    peers.slice(0, 4).forEach((p) => pick.set(p.ticker, p));
    if (curIdx >= 0) {
      for (let i = Math.max(0, curIdx - 1); i <= Math.min(peers.length - 1, curIdx + 1); i++) {
        pick.set(peers[i].ticker, peers[i]);
      }
    }
    const rows = [...pick.values()].sort((a, b) => b.score - a.score).slice(0, 7);
    body.innerHTML = rows.map((p) => {
      const isCur = p.ticker === s.ticker;
      const chgCls = p.daily_change > 0 ? 'up' : (p.daily_change < 0 ? 'down' : 'muted');
      return `
        <tr class="peer-row ${isCur ? 'peer-current' : ''}" data-open-ticker="${escapeHtml(p.ticker)}">
          <td class="mono" style="font-weight:700;">${escapeHtml(p.ticker)}${isCur ? ' <span class="muted" style="font-size:9px;">(目前)</span>' : ''}</td>
          <td class="ta-right num">${fmtPrice(p.price)}</td>
          <td class="ta-right num ${chgCls}">${fmtPct(p.daily_change, 2)}</td>
          <td class="ta-center"><span class="ad-badge ad-${p.acc_dist}" style="width:20px; height:18px; font-size:10px;">${p.acc_dist}</span></td>
          <td class="ta-right num">${p.rr_ratio.toFixed(1)}</td>
          <td class="ta-right num" style="font-weight:700;">${p.score.toFixed(1)}</td>
        </tr>`;
    }).join('');
  }

  async function fetchOhlcBars(ticker) {
    const first = ticker[0].toUpperCase();
    const shard = (first >= 'A' && first <= 'Z') ? first : 'OTHER';
    if (!state.ohlcCache.has(shard)) {
      try {
        const res = await fetch(`data/ohlc/${shard}.json?t=${Date.now()}`);
        if (!res.ok) throw new Error('OHLC shard missing');
        const json = await res.json();
        state.ohlcCache.set(shard, json);
      } catch {
        state.ohlcCache.set(shard, null);
      }
    }
    const bucket = state.ohlcCache.get(shard);
    return bucket && Array.isArray(bucket[ticker]) ? bucket[ticker] : null;
  }

  function computeSmaSeries(bars, period) {
    const out = [];
    let sum = 0;
    for (let i = 0; i < bars.length; i++) {
      sum += bars[i][4];
      if (i >= period) sum -= bars[i - period][4];
      if (i >= period - 1) out.push({ time: bars[i][0], value: Number((sum / period).toFixed(2)) });
    }
    return out;
  }

  function renderTradingViewFallback(s, reasonText) {
    destroyLwc();
    const lwcBox = el('lwc-container');
    const tvBox = el('tv-container');
    const fb = el('chart-fallback');
    lwcBox.classList.add('hidden');
    if (typeof window.TradingView !== 'undefined' && typeof window.TradingView.widget === 'function') {
      fb.classList.add('hidden');
      tvBox.classList.remove('hidden');
      tvBox.innerHTML = '';
      try {
        new window.TradingView.widget({
          autosize: true,
          symbol: s.ticker,
          interval: 'D',
          timezone: 'Asia/Hong_Kong',
          theme: state.theme === 'light' ? 'light' : 'dark',
          style: '1',
          locale: 'zh_TW',
          container_id: 'tv-container',
          studies: [
            { id: 'MASimple@tv-basicstudies', inputs: { length: 20 } },
            { id: 'MASimple@tv-basicstudies', inputs: { length: 50 } },
            'RSI@tv-basicstudies',
          ],
        });
      } catch {
        tvBox.classList.add('hidden');
        fb.classList.remove('hidden');
        fb.innerHTML = `<strong>無法嵌入互動圖表</strong><span>${escapeHtml(reasonText || '外部圖表服務暫時無法連線')}</span><a class="ctrl-btn" href="https://www.tradingview.com/chart/?symbol=${encodeURIComponent(s.ticker)}" target="_blank" rel="noopener noreferrer">於 TradingView 開啟 ${escapeHtml(s.ticker)} ↗</a>`;
      }
    } else {
      tvBox.classList.add('hidden');
      fb.classList.remove('hidden');
      fb.innerHTML = `
        <strong>${escapeHtml(reasonText || 'OHLC 分片數據尚待下次排程生成')}</strong>
        <span class="muted">下次 GitHub Actions 執行升級版 <code>screener.py</code> 後，此處將自動顯示互動 K 線與支撐／阻力／止蝕水平虛線。</span>
        <div style="display:flex; gap:8px; flex-wrap:wrap; justify-content:center; margin-top:4px;">
          <a class="ctrl-btn active" href="https://www.tradingview.com/chart/?symbol=${encodeURIComponent(s.ticker)}" target="_blank" rel="noopener noreferrer">在 TradingView 查看 ↗</a>
          <a class="ctrl-btn" href="futunn://stock?symbol=US.${encodeURIComponent(s.ticker.replace(/-/g, '.'))}">開啟富途牛牛</a>
        </div>`;
    }
  }

  async function renderDrawerChart(s) {
    if (!s) return;
    el('chart-mode-lwc')?.classList.toggle('active', state.chartMode === 'lwc');
    el('chart-mode-tv')?.classList.toggle('active', state.chartMode === 'tv');
    el('toggle-ma20-btn')?.classList.toggle('active', state.showMA20);
    el('toggle-ma50-btn')?.classList.toggle('active', state.showMA50);

    if (state.chartMode === 'tv') {
      renderTradingViewFallback(s, '外部 TradingView 嵌入組件暫時無法載入');
      return;
    }

    const lwcBox = el('lwc-container');
    const tvBox = el('tv-container');
    const fb = el('chart-fallback');
    tvBox.classList.add('hidden');
    fb.classList.add('hidden');
    lwcBox.classList.remove('hidden');
    lwcBox.innerHTML = `<div class="chart-fallback"><span>正在載入 ${escapeHtml(s.ticker)} K 線數據...</span></div>`;

    const bars = await fetchOhlcBars(s.ticker);
    if (!state.activeDrawerStock || state.activeDrawerStock.ticker !== s.ticker) return;

    if (!bars || bars.length < 2) {
      renderTradingViewFallback(s, `尚未有 ${s.ticker} 的本地 120 日 OHLC 分片數據（將於下次日更自動生成）`);
      return;
    }
    if (typeof window.LightweightCharts === 'undefined') {
      renderTradingViewFallback(s, 'Lightweight Charts 圖表庫暫時未能載入');
      return;
    }

    destroyLwc();
    lwcBox.innerHTML = '';

    const isDark = state.theme !== 'light';
    const upColor = cssVar('--up') || '#10B981';
    const downColor = cssVar('--down') || '#F43F5E';

    const chart = window.LightweightCharts.createChart(lwcBox, {
      width: lwcBox.clientWidth || 600,
      height: lwcBox.clientHeight || 300,
      layout: {
        background: { color: isDark ? '#0B0E14' : '#F8FAFC' },
        textColor: isDark ? '#9AA5B6' : '#475569',
      },
      grid: {
        vertLines: { color: isDark ? 'rgba(31,38,51,0.7)' : 'rgba(226,232,240,0.9)' },
        horzLines: { color: isDark ? 'rgba(31,38,51,0.7)' : 'rgba(226,232,240,0.9)' },
      },
      rightPriceScale: { borderColor: isDark ? '#1F2633' : '#CBD5E1' },
      timeScale: { borderColor: isDark ? '#1F2633' : '#CBD5E1', timeVisible: false },
      crosshair: { mode: 0 },
    });

    const candleSeries = chart.addCandlestickSeries({
      upColor,
      downColor,
      borderVisible: false,
      wickUpColor: upColor,
      wickDownColor: downColor,
    });
    candleSeries.setData(bars.map((b) => ({
      time: b[0], open: b[1], high: b[2], low: b[3], close: b[4],
    })));

    // Horizontal dashed price lines: Support, Resistance, Stop Loss
    const lineStyleDashed = window.LightweightCharts.LineStyle.Dashed;
    if (s.resistance > 0) {
      candleSeries.createPriceLine({
        price: s.resistance, color: '#38BDF8', lineWidth: 1, lineStyle: lineStyleDashed, axisLabelVisible: true, title: '阻力',
      });
    }
    if (s.support > 0) {
      candleSeries.createPriceLine({
        price: s.support, color: '#10B981', lineWidth: 1, lineStyle: lineStyleDashed, axisLabelVisible: true, title: '支撐',
      });
    }
    if (s.stop_loss > 0) {
      candleSeries.createPriceLine({
        price: s.stop_loss, color: '#F43F5E', lineWidth: 1, lineStyle: lineStyleDashed, axisLabelVisible: true, title: '止蝕',
      });
    }

    const volSeries = chart.addHistogramSeries({
      priceFormat: { type: 'volume' },
      priceScaleId: '',
    });
    volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.78, bottom: 0 } });
    volSeries.setData(bars.map((b) => ({
      time: b[0],
      value: b[5],
      color: b[4] >= b[1] ? 'rgba(16,185,129,0.28)' : 'rgba(244,63,94,0.28)',
    })));

    if (state.showMA20) {
      const ma20 = chart.addLineSeries({ color: '#F59E0B', lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
      ma20.setData(computeSmaSeries(bars, 20));
    }
    if (state.showMA50) {
      const ma50 = chart.addLineSeries({ color: '#38BDF8', lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
      ma50.setData(computeSmaSeries(bars, 50));
    }

    chart.timeScale().fitContent();
    state.lwcChart = chart;
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        if (state.lwcChart && lwcBox.clientWidth > 0) {
          state.lwcChart.applyOptions({ width: lwcBox.clientWidth, height: lwcBox.clientHeight });
        }
      });
      ro.observe(lwcBox);
      state.lwcResizeObserver = ro;
    }
  }

  function openDrawer(ticker) {
    const stock = ticker === 'SPY'
      ? buildSpyPseudoStock()
      : state.stocks.find((s) => s.ticker === ticker);
    if (!stock) return;
    state.activeDrawerStock = stock;

    updateDrawerHeader(stock);
    el('drawer-inline-pf')?.classList.add('hidden');
    el('lv-support').textContent = fmtPrice(stock.support);
    el('lv-stop').textContent = fmtPrice(stock.stop_loss);
    el('lv-resistance').textContent = fmtPrice(stock.resistance);
    el('lv-rr').textContent = `${stock.rr_ratio.toFixed(1)} : 1`;

    // R/R breakdown bar
    const riskDist = Math.max(stock.price - stock.stop_loss, 0.01);
    const rewardDist = Math.max(stock.resistance - stock.price, 0.01);
    const total = riskDist + rewardDist;
    const riskPctBar = Math.round((riskDist / total) * 100);
    el('rr-bar-risk').style.width = `${riskPctBar}%`;
    el('rr-bar-reward').style.width = `${100 - riskPctBar}%`;
    el('rr-risk-label').textContent = `下行風險 -$${riskDist.toFixed(2)} (${((riskDist / Math.max(stock.price, 0.01)) * 100).toFixed(1)}%)`;
    el('rr-reward-label').textContent = `上行潛力 +$${rewardDist.toFixed(2)} (${((rewardDist / Math.max(stock.price, 0.01)) * 100).toFixed(1)}%)`;
    el('drawer-setup-summary').textContent = stock.setup_tag || '—';

    el('drawer-diag-grid').innerHTML = `
      <div class="diag-kv"><span>D20</span><strong class="${stock.d20 >= 0 ? 'up' : 'down'}">${fmtPct(stock.d20, 1)}</strong></div>
      <div class="diag-kv"><span>D50</span><strong class="${stock.d50 != null && stock.d50 >= 0 ? 'up' : (stock.d50 != null ? 'down' : 'muted')}">${stock.d50 != null ? fmtPct(stock.d50, 1) : '—'}</strong></div>
      <div class="diag-kv"><span>D200</span><strong class="${stock.d200 >= 0 ? 'up' : 'down'}">${fmtPct(stock.d200, 1)}</strong></div>
      <div class="diag-kv"><span>RSI(14)</span><strong>${stock.rsi != null ? stock.rsi.toFixed(1) : '—'}</strong></div>
      <div class="diag-kv"><span>量比</span><strong>${stock.vol_ratio != null ? `${stock.vol_ratio.toFixed(2)}x` : '—'}</strong></div>
      <div class="diag-kv"><span>距52週高</span><strong>${stock.dist_52w_high != null ? fmtPct(stock.dist_52w_high, 1) : '—'}</strong></div>`;

    updateDrawerCalculator(stock);
    renderPeerComparison(stock);

    el('drawer-backdrop').classList.add('open');
    el('detail-drawer').classList.add('open');
    el('drawer-backdrop').setAttribute('aria-hidden', 'false');
    el('detail-drawer').setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';

    renderDrawerChart(stock);
  }

  function closeDrawer() {
    el('drawer-backdrop')?.classList.remove('open');
    el('detail-drawer')?.classList.remove('open');
    el('drawer-backdrop')?.setAttribute('aria-hidden', 'true');
    el('detail-drawer')?.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    destroyLwc();
    state.activeDrawerStock = null;
  }

  // --- Data Loading ---
  async function loadAllData() {
    try {
      const [dataRes, statusRes, histRes] = await Promise.all([
        fetch(`screener_data.json?t=${Date.now()}`),
        fetch(`status.json?t=${Date.now()}`).catch(() => null),
        fetch(`history_picks.json?t=${Date.now()}`).catch(() => null),
      ]);
      if (!dataRes.ok) throw new Error(`HTTP ${dataRes.status}`);
      const payload = await dataRes.json();

      if (statusRes && statusRes.ok) {
        try { state.statusInfo = await statusRes.json(); } catch {}
      }
      if (histRes && histRes.ok) {
        try { state.historyData = await histRes.json(); } catch {}
      }

      const rawStocks = Array.isArray(payload) ? payload : (payload.stocks || []);
      state.stocks = rawStocks.map(normalizeStock);
      state.market = payload.market || null;
      state.breadth = payload.breadth || null;
      state.sectorRotation = Array.isArray(payload.sector_rotation) ? payload.sector_rotation : [];
      state.gicsRotation = Array.isArray(payload.gics_sector_rotation) ? payload.gics_sector_rotation : [];
      state.payloadMeta = {
        market_date: payload.market_date || '',
        updated_at: payload.updated_at || '',
        updated_at_iso: payload.updated_at_iso || '',
        market_close: payload.market_close || null,
        data_status: payload.data_status || 'ok',
        is_fallback: !!payload.is_fallback,
        warnings: Array.isArray(payload.validation_warnings) ? payload.validation_warnings : [],
      };

      // If old payload lacks breadth, calculate honestly from loaded stocks
      if (!state.breadth && state.stocks.length > 0) {
        const n = state.stocks.length;
        state.breadth = {
          total: n,
          above_20ma_pct: Number(((state.stocks.filter((s) => s.d20 >= 0).length / n) * 100).toFixed(1)),
          above_50ma_pct: Number(((state.stocks.filter((s) => s.d50 >= 0).length / n) * 100).toFixed(1)),
          above_200ma_pct: Number(((state.stocks.filter((s) => s.d200 >= 0).length / n) * 100).toFixed(1)),
          up_count: state.stocks.filter((s) => s.daily_change > 0).length,
          down_count: state.stocks.filter((s) => s.daily_change < 0).length,
          acc_ab_count: state.stocks.filter((s) => s.acc_dist === 'A' || s.acc_dist === 'B').length,
        };
      }

      updateCounts();
      renderKpiStrip();
      renderTop5();
      syncFilterChipStates();
      renderSectorViz();
      syncTabButtons();
      applyFiltersAndRender();
    } catch (err) {
      console.error('載入 screener_data.json 失敗:', err);
      const errHtml = `<div class="empty-state"><strong>無法讀取市場數據</strong><span>請檢查網路連線或稍後重新整理。</span><button class="ctrl-btn" type="button" onclick="location.reload()">重新載入</button></div>`;
      if (el('table-body')) el('table-body').innerHTML = `<tr><td colspan="8">${errHtml}</td></tr>`;
      if (el('card-list')) el('card-list').innerHTML = `<div class="panel" style="grid-column:1/-1;">${errHtml}</div>`;
      if (el('top5-grid')) el('top5-grid').innerHTML = `<div class="top5-empty">數據讀取異常，暫無法顯示 Top 5。</div>`;
      showToast('數據讀取失敗，請重新整理網頁', 'err');
    }
  }

  // --- Event Binding (inside DOMContentLoaded -> zero null errors) ---
  function bindEvents() {
    // Theme & Color Convention
    el('theme-toggle-btn')?.addEventListener('click', () => {
      applyTheme(state.theme === 'dark' ? 'light' : 'dark');
    });
    el('color-conv-btn')?.addEventListener('click', () => {
      applyColorConv(state.colorConv === 'us' ? 'hk' : 'us');
      showToast(state.colorConv === 'us' ? '已切換為美股慣例：綠升紅跌' : '已切換為港股慣例：紅升綠跌', 'ok');
    });

    // View mode
    el('view-table-btn')?.addEventListener('click', () => {
      state.viewMode = 'table';
      saveRaw(STORAGE_KEYS.viewMode, 'table');
      syncTabButtons();
    });
    el('view-card-btn')?.addEventListener('click', () => {
      state.viewMode = 'card';
      saveRaw(STORAGE_KEYS.viewMode, 'card');
      syncTabButtons();
    });

    // Copy filtered tickers
    const copyAllHandler = () => {
      const list = getFilteredData();
      if (list.length === 0) return showToast('目前無可複製的股票代號', 'warn');
      copyText(list.map((s) => s.ticker).join(', '), `已複製 ${list.length} 隻股票代號`);
    };
    el('copy-all-btn')?.addEventListener('click', copyAllHandler);
    el('m-nav-copy')?.addEventListener('click', copyAllHandler);

    // Mobile bottom nav
    el('m-nav-watchlist')?.addEventListener('click', () => {
      state.filters.gateMode = state.filters.gateMode === 'watchlist' ? 'all' : 'watchlist';
      saveJson(STORAGE_KEYS.filters, state.filters);
      syncTabButtons();
      applyFiltersAndRender();
    });
    el('m-nav-top')?.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));

    // Fallback banner toggle
    el('fallback-pill')?.addEventListener('click', () => {
      const b = el('fallback-banner');
      if (!b) return;
      const open = b.classList.toggle('hidden');
      el('fallback-pill').setAttribute('aria-expanded', String(!open));
    });
    el('fallback-banner-close')?.addEventListener('click', () => {
      el('fallback-banner')?.classList.add('hidden');
    });

    // KPI SPY click
    el('kpi-spy')?.addEventListener('click', () => openDrawer('SPY'));
    el('kpi-spy')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDrawer('SPY'); } });

    // Top 5 collapse & export
    const applyTop5Collapsed = () => {
      el('top5-grid')?.classList.toggle('hidden', state.top5Collapsed);
      const b = el('toggle-top5-btn');
      if (b) b.textContent = state.top5Collapsed ? '展開 ▾' : '收起 ▴';
    };
    applyTop5Collapsed();
    el('toggle-top5-btn')?.addEventListener('click', () => {
      state.top5Collapsed = !state.top5Collapsed;
      saveRaw(STORAGE_KEYS.top5Collapsed, state.top5Collapsed ? '1' : '0');
      applyTop5Collapsed();
    });
    el('export-top5-json-btn')?.addEventListener('click', () => exportTop5('json'));
    el('export-top5-csv-btn')?.addEventListener('click', () => exportTop5('csv'));

    // Sector rotation controls
    const applySectorCollapsed = () => {
      el('sector-viz-body')?.classList.toggle('hidden', state.sectorCollapsed);
      const b = el('toggle-sector-btn');
      if (b) b.textContent = state.sectorCollapsed ? '展開 ▾' : '收起 ▴';
    };
    applySectorCollapsed();
    el('toggle-sector-btn')?.addEventListener('click', () => {
      state.sectorCollapsed = !state.sectorCollapsed;
      saveRaw(STORAGE_KEYS.sectorCollapsed, state.sectorCollapsed ? '1' : '0');
      applySectorCollapsed();
    });
    el('sec-source-gics')?.addEventListener('click', () => {
      state.sectorSource = 'gics';
      saveRaw(STORAGE_KEYS.sectorSource, 'gics');
      renderSectorViz();
    });
    el('sec-source-theme')?.addEventListener('click', () => {
      state.sectorSource = 'theme';
      saveRaw(STORAGE_KEYS.sectorSource, 'theme');
      renderSectorViz();
    });
    el('sec-viz-treemap')?.addEventListener('click', () => {
      state.sectorViz = 'treemap';
      saveRaw(STORAGE_KEYS.sectorViz, 'treemap');
      renderSectorViz();
    });
    el('sec-viz-quadrant')?.addEventListener('click', () => {
      state.sectorViz = 'quadrant';
      saveRaw(STORAGE_KEYS.sectorViz, 'quadrant');
      renderSectorViz();
    });

    // Tabs
    ['all', 'recommended', 'eligible', 'watchlist', 'portfolio', 'history'].forEach((mode) => {
      el(`tab-${mode}`)?.addEventListener('click', () => {
        state.filters.gateMode = mode;
        if (mode === 'recommended') { state.sort = { key: 'watch_rank', asc: true }; }
        saveJson(STORAGE_KEYS.filters, state.filters);
        saveJson(STORAGE_KEYS.sort, state.sort);
        syncTabButtons();
        applyFiltersAndRender();
      });
    });

    // Filter panel toggle
    el('toggle-filter-btn')?.addEventListener('click', () => {
      const fp = el('filter-panel');
      if (!fp) return;
      const hidden = fp.classList.toggle('hidden');
      el('toggle-filter-btn').classList.toggle('active', !hidden);
    });

    // Filter chip delegation
    el('filter-panel')?.addEventListener('click', (e) => {
      const chip = e.target.closest('.filter-chip');
      if (!chip) return;
      const grp = chip.dataset.group;
      const val = chip.dataset.val;
      if (val === '__ALL__') {
        state.filters[grp] = [];
      } else {
        const arr = state.filters[grp];
        const idx = arr.indexOf(val);
        if (idx >= 0) arr.splice(idx, 1);
        else arr.push(val);
      }
      saveJson(STORAGE_KEYS.filters, state.filters);
      syncFilterChipStates();
      renderSectorViz();
      applyFiltersAndRender();
    });

    el('clear-filters-btn')?.addEventListener('click', resetAllFilters);

    // Search input
    const searchInput = el('search-input');
    const searchClear = el('search-clear-btn');
    if (searchInput) {
      searchInput.value = state.filters.search || '';
      searchClear?.classList.toggle('hidden', !searchInput.value);
      searchInput.addEventListener('input', (e) => {
        state.filters.search = e.target.value;
        searchClear?.classList.toggle('hidden', !e.target.value);
        saveJson(STORAGE_KEYS.filters, state.filters);
        applyFiltersAndRender();
      });
    }
    searchClear?.addEventListener('click', () => {
      if (searchInput) searchInput.value = '';
      state.filters.search = '';
      searchClear.classList.add('hidden');
      saveJson(STORAGE_KEYS.filters, state.filters);
      applyFiltersAndRender();
    });

    // Sortable table headers
    document.querySelectorAll('.screener-table thead th.sortable').forEach((th) => {
      th.addEventListener('click', () => {
        const key = th.dataset.sort;
        if (state.sort.key === key) state.sort.asc = !state.sort.asc;
        else state.sort = { key, asc: key === 'ticker' || key === 'rank' || key === 'watch_rank' || key === 'acc_dist' };
        saveJson(STORAGE_KEYS.sort, state.sort);
        applyFiltersAndRender();
      });
    });

    // Global click delegation for stock open / watchlist / copy / remove portfolio / reset
    document.addEventListener('click', (e) => {
      const resetBtn = e.target.closest('[data-action="reset-filters"]');
      if (resetBtn) { resetAllFilters(); return; }

      const copyBtn = e.target.closest('[data-copy-ticker]');
      if (copyBtn) {
        e.stopPropagation();
        const t = copyBtn.getAttribute('data-copy-ticker');
        copyText(t, `已複製代碼：${t}`);
        return;
      }

      const watchBtn = e.target.closest('[data-watch-ticker]');
      if (watchBtn) {
        e.stopPropagation();
        toggleWatchlist(watchBtn.getAttribute('data-watch-ticker'));
        return;
      }

      const rmPf = e.target.closest('[data-remove-pf]');
      if (rmPf) {
        const t = rmPf.getAttribute('data-remove-pf');
        state.portfolio = state.portfolio.filter((p) => p.ticker !== t);
        saveJson(STORAGE_KEYS.portfolio, state.portfolio);
        updateCounts();
        renderPortfolioPanel();
        applyFiltersAndRender();
        showToast(`已移除持倉：${t}`, 'ok');
        return;
      }

      const openTarget = e.target.closest('[data-open-ticker]');
      if (openTarget) {
        openDrawer(openTarget.getAttribute('data-open-ticker'));
      }
    });

    // Portfolio form
    el('pf-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const t = el('pf-ticker-input').value;
      const c = el('pf-cost-input').value;
      const sh = el('pf-shares-input').value;
      const n = el('pf-note-input').value;
      if (!upsertPortfolio(t, c, sh, n)) {
        showToast('請輸入有效的股票代號及大於 0 的均價', 'warn');
        return;
      }
      el('pf-ticker-input').value = '';
      el('pf-cost-input').value = '';
      el('pf-shares-input').value = '';
      el('pf-note-input').value = '';
      renderPortfolioPanel();
      applyFiltersAndRender();
      showToast(`已儲存持倉：${t.trim().toUpperCase()}`, 'ok');
    });

    // Drawer controls
    el('drawer-close-btn')?.addEventListener('click', closeDrawer);
    el('drawer-backdrop')?.addEventListener('click', closeDrawer);
    el('drawer-watch-btn')?.addEventListener('click', () => {
      if (state.activeDrawerStock && state.activeDrawerStock.ticker !== 'SPY') {
        toggleWatchlist(state.activeDrawerStock.ticker);
      }
    });
    el('drawer-pf-toggle-btn')?.addEventListener('click', () => {
      const s = state.activeDrawerStock;
      if (!s || s.ticker === 'SPY') return showToast('基準指數不可加入持倉', 'warn');
      const box = el('drawer-inline-pf');
      const hidden = box.classList.toggle('hidden');
      if (!hidden) {
        const existing = state.portfolio.find((p) => p.ticker === s.ticker);
        el('drawer-pf-cost').value = existing ? String(existing.cost) : String(s.price.toFixed(2));
        el('drawer-pf-shares').value = existing && existing.shares ? String(existing.shares) : '';
      }
    });
    el('drawer-pf-save-btn')?.addEventListener('click', () => {
      const s = state.activeDrawerStock;
      if (!s) return;
      const existing = state.portfolio.find((p) => p.ticker === s.ticker);
      if (upsertPortfolio(s.ticker, el('drawer-pf-cost').value, el('drawer-pf-shares').value, existing ? existing.note : '')) {
        el('drawer-inline-pf').classList.add('hidden');
        applyFiltersAndRender();
        if (state.filters.gateMode === 'portfolio') renderPortfolioPanel();
        showToast(`已更新 ${s.ticker} 私密持倉`, 'ok');
      } else {
        showToast('請輸入大於 0 的買入均價', 'warn');
      }
    });

    // Chart mode & MA toggles
    el('chart-mode-lwc')?.addEventListener('click', () => {
      state.chartMode = 'lwc';
      if (state.activeDrawerStock) renderDrawerChart(state.activeDrawerStock);
    });
    el('chart-mode-tv')?.addEventListener('click', () => {
      state.chartMode = 'tv';
      if (state.activeDrawerStock) renderDrawerChart(state.activeDrawerStock);
    });
    el('toggle-ma20-btn')?.addEventListener('click', () => {
      state.showMA20 = !state.showMA20;
      if (state.activeDrawerStock && state.chartMode === 'lwc') renderDrawerChart(state.activeDrawerStock);
    });
    el('toggle-ma50-btn')?.addEventListener('click', () => {
      state.showMA50 = !state.showMA50;
      if (state.activeDrawerStock && state.chartMode === 'lwc') renderDrawerChart(state.activeDrawerStock);
    });

    // Position risk calculator
    el('calc-account-input')?.addEventListener('input', (e) => {
      const v = Number(e.target.value);
      if (Number.isFinite(v) && v >= 1000) {
        state.calcAccount = v;
        saveRaw(STORAGE_KEYS.calcAccount, String(v));
        updateDrawerCalculator(state.activeDrawerStock);
      }
    });
    el('calc-risk-input')?.addEventListener('input', (e) => {
      const v = Number(e.target.value);
      if (Number.isFinite(v) && v >= 0.1 && v <= 10) {
        state.calcRiskPct = v;
        saveRaw(STORAGE_KEYS.calcRisk, String(v));
        updateDrawerCalculator(state.activeDrawerStock);
      }
    });
    el('copy-futu-order-btn')?.addEventListener('click', () => {
      const s = state.activeDrawerStock;
      if (!s) return;
      const riskDist = Math.max(s.price - s.stop_loss, 0.01);
      const shares = Math.max(0, Math.floor((state.calcAccount * (state.calcRiskPct / 100)) / riskDist));
      const txt = `[富途參考] US.${s.ticker.replace(/-/g, '.')} | 現價 $${s.price.toFixed(2)} | 入場區 $${s.support.toFixed(2)}-$${s.price.toFixed(2)} | 建議 ${shares} 股 | Stop Limit 觸發 $${s.stop_loss.toFixed(2)} 限價 $${s.stop_limit_price.toFixed(2)} | Trailing Stop ${s.trailing_stop_pct}% | 阻力 $${s.resistance.toFixed(2)} | R/R ${s.rr_ratio.toFixed(1)}:1`;
      copyText(txt, `已複製 ${s.ticker} 富途參考參數`);
    });

    // Guide modal
    el('guide-btn')?.addEventListener('click', () => el('guide-modal')?.classList.remove('hidden'));
    el('guide-close-btn')?.addEventListener('click', () => el('guide-modal')?.classList.add('hidden'));
    el('guide-modal')?.addEventListener('click', (e) => {
      if (e.target === el('guide-modal')) el('guide-modal').classList.add('hidden');
    });

    // Keyboard Esc closes drawer / guide modal
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (el('detail-drawer')?.classList.contains('open')) closeDrawer();
        else el('guide-modal')?.classList.add('hidden');
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    applyTheme(state.theme);
    document.documentElement.setAttribute('data-market-colors', state.colorConv);
    const lbl = el('color-conv-label');
    if (lbl) lbl.textContent = state.colorConv === 'us' ? '美股 綠升紅跌' : '港股 紅升綠跌';
    bindEvents();
    loadAllData();
  });
})();
