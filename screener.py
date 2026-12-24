#!/usr/bin/env python3
# -*- coding: utf-8 -*-
from __future__ import annotations
"""
AlphaPulse · 美股量化動能篩選系統 (S&P 500 Screener PRO v2.0)
Repo: leungchunyuen311-rgb/my-stock-screener
新增：ATR(14) 富途止蝕限價/追蹤止蝕參數、財報避雷針、市場廣度與板塊輪動、
      Top 5 歷史戰績自動追蹤 (history_picks.json)、富途 OpenAPI 訊號匯出 (futu_signals.json)
"""

import datetime
from collections import Counter, defaultdict
import json
import os
import sys
from typing import Dict, List, Tuple, Any

from screener_io import (
    atomic_write_json,
    build_status_payload,
    compute_us_market_close_status,
    count_weekdays_between,
    expected_last_closed_trading_day,
    is_date_regression,
    load_json_safe,
    parse_iso_date,
    save_daily_snapshot,
    save_ohlc_shards,
    should_skip_schedule_run,
    validate_payload,
)
from alpaca_fetcher import fetch_alpaca_daily_dfs, has_alpaca_credentials

try:
    import pandas as pd
except ImportError:
    pd = None

try:
    import yfinance as yf
except ImportError:
    yf = None

SCHEMA_VERSION = '2.1'

# 核心巨型權重
MEGA_BLUE_CHIPS = {
    'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'NVDA', 'TSM', 'LLY', 'AVGO', 'UNH',
    'CAT', 'BRK-B', 'JNJ', 'JPM'
}

# 自訂熱門主題分類映射表（優先匹配）
SECTOR_MAP = {
    'AI & 半導體': {
        'NVDA', 'AMD', 'TSM', 'QCOM', 'ARM', 'MU', 'MRVL', 'AMAT', 'LRCX',
        'KLAC', 'INTC', 'AVGO', 'TXN', 'ADI', 'MPWR', 'ON', 'MCHP'
    },
    '雲端 & 軟件': {
        'MSFT', 'GOOGL', 'CRM', 'NOW', 'PLTR', 'SHOP', 'ADBE', 'INTU',
        'WDAY', 'SNOW', 'DDOG', 'NET', 'ZS'
    },
    '網絡安全': {'CRWD', 'PANW', 'FTNT', 'OKTA', 'CYBR'},
    '巨型權重': {
        'AAPL', 'MSFT', 'NVDA', 'GOOGL', 'AMZN', 'META', 'TSLA', 'BRK-B'
    },
    '生物醫藥': {
        'LLY', 'UNH', 'JNJ', 'ABBV', 'MRK', 'PFE', 'TMO', 'ABT', 'DHR',
        'AMGN', 'BMY', 'GILD', 'MRNA', 'VRTX'
    },
    '金融與周期': {
        'JPM', 'V', 'MA', 'BAC', 'WFC', 'MS', 'GS', 'HOOD', 'AXP', 'CAT',
        'DE', 'GE', 'BA', 'UNP'
    }
}

# 標普 500 官方 GICS 11 大板塊中文化對照
GICS_CN = {
    'Information Technology': '科技資訊',
    'Health Care': '醫療保健',
    'Financials': '金融銀行',
    'Consumer Discretionary': '可選消費',
    'Communication Services': '通訊媒體',
    'Industrials': '工業製造',
    'Consumer Staples': '民生消費',
    'Energy': '能源石油',
    'Utilities': '公用事業',
    'Real Estate': '房地產',
    'Materials': '基礎原材料',
}

GICS_MAP: dict[str, str] = {}
COMPANY_NAME_MAP: dict[str, str] = {}

CHIP_ORDER = {'A': 0, 'B': 1, 'C': 2, 'D': 3, 'E': 4}


def get_sector(ticker: str) -> str:
    for sector, tickers in SECTOR_MAP.items():
        if ticker in tickers:
            return sector
    return GICS_MAP.get(ticker, '綜合 / 其他')


def get_gics_sector(ticker: str) -> str:
    return GICS_MAP.get(ticker, '綜合 / 其他')


def get_company_name(ticker: str) -> str:
    return COMPANY_NAME_MAP.get(ticker, ticker)


def get_sp500_tickers() -> list[str]:
    global GICS_MAP, COMPANY_NAME_MAP
    try:
        print('正在下載 S&P 500 最新成分股名單...')
        url = 'https://raw.githubusercontent.com/datasets/s-and-p-500-companies/master/data/constituents.csv'
        df = pd.read_csv(url)
        for _, row in df.iterrows():
            sym = str(row['Symbol']).replace('.', '-')
            gics = str(row.get('GICS Sector', '綜合 / 其他'))
            sec_name = str(row.get('Security', '') or '').strip()
            GICS_MAP[sym] = GICS_CN.get(gics, gics)
            if sec_name and sec_name.lower() != 'nan':
                COMPANY_NAME_MAP[sym] = sec_name
        return [str(t).replace('.', '-') for t in df['Symbol'].tolist()]
    except Exception as e:
        print(f'下載名單失敗，使用核心備用名單: {e}')
        fallback_tickers = [
            'QCOM', 'ARM', 'AMAT', 'LRCX', 'MRVL', 'AMD', 'MSFT', 'AAPL',
            'MU', 'INTC', 'META', 'SHOP', 'LLY', 'TSM', 'PLTR', 'GOOGL',
            'CRWD', 'PANW', 'NOW', 'HOOD', 'KLAC', 'TSLA', 'AMZN', 'AVGO',
            'CRM', 'CAT', 'DELL', 'MRNA', 'WBD', 'UNH', 'NVDA', 'WDC'
        ]
        return fallback_tickers


def extract_ticker_df(data: pd.DataFrame, ticker: str, total_tickers: int) -> pd.DataFrame | None:
    """兼顧 yfinance 所有版本之 MultiIndex 欄位抽取 (Field, Ticker) 與 (Ticker, Field)"""
    if data is None or data.empty:
        return None
    try:
        if not isinstance(data.columns, pd.MultiIndex):
            if 'Close' in data.columns:
                return data.dropna(subset=['Close'])
            return None

        level0 = data.columns.get_level_values(0)
        level1 = data.columns.get_level_values(1)

        if ticker in level0:
            df = data[ticker].copy()
            if 'Close' in df.columns:
                return df.dropna(subset=['Close'])

        if ticker in level1:
            df = data.xs(ticker, axis=1, level=1).copy()
            if 'Close' in df.columns:
                return df.dropna(subset=['Close'])

        if total_tickers == 1:
            df_l0 = data.copy()
            df_l0.columns = df_l0.columns.get_level_values(0)
            if 'Close' in df_l0.columns:
                return df_l0.dropna(subset=['Close'])

            df_l1 = data.copy()
            df_l1.columns = df_l1.columns.get_level_values(1)
            if 'Close' in df_l1.columns:
                return df_l1.dropna(subset=['Close'])

        return None
    except Exception:
        return None


def compute_rsi(series: pd.Series, period: int = 14) -> float:
    """標準 Wilder's Smoothing RSI(14)，與 TradingView / 富途數值一致"""
    try:
        s = series.dropna().astype(float)
        if len(s) < period + 1:
            return 50.0
        delta = s.diff()
        gain = delta.clip(lower=0.0)
        loss = -delta.clip(upper=0.0)
        avg_gain = gain.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
        avg_loss = loss.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
        last_gain = float(avg_gain.iloc[-1])
        last_loss = float(avg_loss.iloc[-1])
        if last_loss == 0.0:
            return 50.0 if last_gain == 0.0 else 100.0
        rs = last_gain / last_loss
        rsi = 100.0 - (100.0 / (1.0 + rs))
        return round(float(rsi), 1) if not pd.isna(rsi) else 50.0
    except Exception:
        return 50.0


def compute_atr14(df: pd.DataFrame, current_price: float, period: int = 14) -> float:
    """計算 14 日平均真實波幅 (ATR14)，供富途追蹤止蝕單 (Trailing Stop) 參考"""
    try:
        if len(df) < 5 or 'Close' not in df.columns:
            return round(current_price * 0.025, 2)
        highs = df['High'] if 'High' in df.columns else df['Close']
        lows = df['Low'] if 'Low' in df.columns else df['Close']
        prev_close = df['Close'].shift(1)
        tr = pd.concat([
            (highs - lows).abs(),
            (highs - prev_close).abs(),
            (lows - prev_close).abs(),
        ], axis=1).max(axis=1)
        atr = tr.rolling(window=period, min_periods=min(5, len(tr))).mean().iloc[-1]
        if pd.isna(atr) or atr <= 0:
            return round(current_price * 0.025, 2)
        return round(float(atr), 2)
    except Exception:
        return round(current_price * 0.025, 2)


def compute_acc_dist(df: pd.DataFrame) -> str:
    """計算歐奈爾 IBD 機構籌碼吸籌/派發評級 (A~E)"""
    try:
        recent = df.tail(20)
        if len(recent) < 10 or 'Volume' not in recent.columns:
            return 'C'

        price_diff = recent['Close'].diff()
        highs = recent['High'] if 'High' in recent.columns else recent['Close']
        lows = recent['Low'] if 'Low' in recent.columns else recent['Close']
        closes = recent['Close']

        denom = (highs - lows).replace(0, 0.001)
        clv = (closes - lows) / denom

        up_mask = (price_diff > 0) & (clv >= 0.35)
        down_mask = (price_diff < 0) | ((price_diff >= 0) & (clv < 0.25))

        up_vol = recent.loc[up_mask, 'Volume'].sum()
        down_vol = recent.loc[down_mask, 'Volume'].sum()
        ratio = (up_vol / down_vol) if down_vol > 0 else 2.0

        if ratio >= 1.35:
            return 'A'
        elif ratio >= 1.12:
            return 'B'
        elif ratio >= 0.88:
            return 'C'
        elif ratio >= 0.70:
            return 'D'
        else:
            return 'E'
    except Exception:
        return 'C'


def classify_position(d20: float, rsi: float) -> str:
    if d20 >= 10.0 or rsi >= 74.0:
        return '過熱'
    elif d20 <= -10.0 or rsi < 30.0:
        return '超賣'
    elif 2.0 <= d20 < 10.0 and rsi >= 50.0:
        return '偏強'
    elif -10.0 < d20 < -2.0 or (30.0 <= rsi < 42.0):
        return '偏弱'
    else:
        return '中性'


def classify_category(ticker: str, d50: float, d200: float, event: str = 'Clear') -> str:
    if event == 'Block' or d200 < -5.0:
        return '留神'
    if ticker in MEGA_BLUE_CHIPS and d200 >= -4.0:
        return '穩陣'
    if d200 >= 10.0 and d50 >= 0.0:
        return '穩陣'
    if d200 >= 0.0:
        return '睇位'
    return '留神'


def determine_advanced_metrics(
    d20: float,
    d50: float,
    d200: float,
    rsi: float,
    daily_change: float,
    event: str,
    acc_dist: str,
    position: str,
    vol_ratio: float,
    sector_pct: float,
    dollar_vol_20: float,
) -> tuple[str, str, str, float]:
    """計算進階衍生狀態與新版量化排榜得分"""
    oi_status = 'OI 壓頂' if d20 >= 10.0 else ('OI 同向' if d20 <= 2.0 else '中性')

    if event == 'Block' or d200 < -15.0:
        filter_status = '規避'
    elif d20 >= 10.0 or rsi >= 73.0:
        filter_status = '不宜'
    elif d200 >= 5.0 and (-3.5 <= d20 <= 3.0) and event == 'Clear':
        filter_status = '確認'
    else:
        filter_status = '觀望'

    if d200 >= 20.0 and (1.0 <= d20 <= 6.0) and event == 'Clear':
        setup = 'Z ZEBRA'
    elif d200 >= 15.0 and (-3.0 <= d20 <= 4.0) and event == 'Clear':
        setup = 'L LEAPS'
    elif d200 >= 10.0 and (-3.5 <= d20 <= 2.5) and event == 'Clear':
        setup = 'P PMCC'
    elif d200 >= 5.0 and (-4.0 <= d20 <= 4.0) and event == 'Clear':
        setup = 'W Wheel'
    else:
        setup = '—'

    norm_d20 = min(max(d20, -8.0), 12.0)
    norm_d50 = min(max(d50, -10.0), 18.0)
    norm_d200 = min(max(d200, -15.0), 25.0)
    pulse = min(max(daily_change, -6.0), 8.0)

    chip = {'A': 6.5, 'B': 3.5, 'C': 0.0, 'D': -6.0, 'E': -10.0}.get(acc_dist, 0.0)

    if position == '過熱':
        zone = -4.0
    elif position == '偏強':
        zone = 2.0
    elif position == '偏弱':
        zone = -1.0
    elif position == '超賣' and acc_dist in ('A', 'B'):
        zone = 3.0
    else:
        zone = 0.0

    volume_score = 0.0
    if vol_ratio >= 1.5 and daily_change > 0:
        volume_score += 3.0
    if vol_ratio < 0.7 and daily_change >= 4.0:
        volume_score -= 2.0

    sector_score = (sector_pct - 0.5) * 8.0

    extension_penalty = max(0.0, d20 - 8.0) * 0.7
    if rsi >= 75.0:
        extension_penalty += 2.5
    if daily_change > 8.0:
        extension_penalty += 5.0  # 單日暴升 >8% 追高懲罰，避免消息股霸佔榜首

    score = (
        0.65 * pulse
        + 0.5 * norm_d20
        + 0.25 * norm_d50
        + 0.15 * norm_d200
        + chip
        + zone
        + volume_score
        + sector_score
        - extension_penalty
    )
    if dollar_vol_20 < 20_000_000:
        score *= 0.5

    score = round(score, 2)
    return filter_status, setup, oi_status, score


# ---------------------------------------------------------------------------
# 財報避雷針 (Earnings Avoidance Radar)
# ---------------------------------------------------------------------------

def _normalize_date(val: Any) -> datetime.date | None:
    if val is None:
        return None
    if isinstance(val, datetime.datetime):
        return val.date()
    if isinstance(val, datetime.date):
        return val
    if hasattr(val, 'to_pydatetime'):
        try:
            return val.to_pydatetime().date()
        except Exception:
            return None
    if isinstance(val, str):
        try:
            return datetime.date.fromisoformat(val[:10])
        except Exception:
            return None
    return None


def fetch_next_earnings_date(ticker: str, ref_date: datetime.date) -> tuple[str, int | None]:
    """透過 yfinance 查詢單隻股票下一次財報公佈日期（容錯處理不同版本回傳格式）"""
    if yf is None:
        return '', None
    try:
        tk = yf.Ticker(ticker)
        cal = tk.calendar
        candidates: list[datetime.date] = []
        if isinstance(cal, dict):
            raw_ed = cal.get('Earnings Date')
            if isinstance(raw_ed, (list, tuple)):
                for item in raw_ed:
                    d = _normalize_date(item)
                    if d is not None:
                        candidates.append(d)
            else:
                d = _normalize_date(raw_ed)
                if d is not None:
                    candidates.append(d)
        elif pd is not None and isinstance(cal, pd.DataFrame) and not cal.empty:
            if 'Earnings Date' in cal.index:
                for item in cal.loc['Earnings Date'].values:
                    d = _normalize_date(item)
                    if d is not None:
                        candidates.append(d)
            elif 'Earnings Date' in cal.columns:
                for item in cal['Earnings Date'].values:
                    d = _normalize_date(item)
                    if d is not None:
                        candidates.append(d)

        future_dates = sorted(d for d in candidates if d >= ref_date)
        if future_dates:
            next_d = future_dates[0]
            diff = (next_d - ref_date).days
            return next_d.isoformat(), diff
    except Exception:
        pass
    return '', None


def enrich_candidates_with_earnings(
    raw_list: list[dict],
    ref_date: datetime.date,
    max_check: int = 30,
) -> None:
    """為最具潛力的候選股（最多 30 隻）補抓財報日期，0~7日標記 Block，8~14日標記 Soon"""
    candidates = [x for x in raw_list if x.get('eligible')]
    candidates.sort(key=watch_sort_key)
    check_list = candidates[:max_check]
    if not check_list:
        return

    print(f'正在檢查前 {len(check_list)} 隻候選股財報日期（財報避雷針）...')
    blocked = 0
    soon = 0
    for item in check_list:
        ed_str, days = fetch_next_earnings_date(item['ticker'], ref_date)
        if ed_str and days is not None:
            item['event_date'] = ed_str
            item['days_to_earnings'] = days
            if 0 <= days <= 7:
                item['event'] = 'Block'
                item['category'] = '留神'
                blocked += 1
            elif 8 <= days <= 14:
                item['event'] = 'Soon'
                soon += 1
            else:
                item['event'] = 'Clear'
    print(f'財報避雷完成：7日內避雷 {blocked} 隻 | 8~14日預警 {soon} 隻')


# ---------------------------------------------------------------------------
# Watchlist / 形態買點過濾層
# ---------------------------------------------------------------------------

def compute_spy_regime(spy_close: pd.Series) -> dict:
    if isinstance(spy_close, pd.DataFrame):
        spy_close = spy_close.iloc[:, 0]
    spy_close = spy_close.dropna()
    price = float(spy_close.iloc[-1])
    prev_price = float(spy_close.iloc[-2]) if len(spy_close) >= 2 else price
    daily_change_pct = round(((price - prev_price) / prev_price) * 100, 2) if prev_price else 0.0
    sma20 = float(spy_close.rolling(20).mean().iloc[-1])
    sma50 = (
        float(spy_close.rolling(50).mean().iloc[-1])
        if len(spy_close) >= 50
        else float(spy_close.mean())
    )
    sma200 = (
        float(spy_close.rolling(200).mean().iloc[-1])
        if len(spy_close) >= 200
        else float(spy_close.mean())
    )
    d20 = round(((price - sma20) / sma20) * 100, 1) if sma20 else 0.0
    d50 = round(((price - sma50) / sma50) * 100, 1) if sma50 else 0.0
    d200 = round(((price - sma200) / sma200) * 100, 1) if sma200 else 0.0

    if price > sma200 and d20 > -3:
        regime, label = 'open', '開'
    elif price > sma200:
        regime, label = 'half', '半倉'
    else:
        regime, label = 'closed', '關'

    return {
        'ticker': 'SPY',
        'price': round(price, 2),
        'sma50': round(sma50, 2),
        'sma200': round(sma200, 2),
        'd20': d20,
        'd50': d50,
        'd200': d200,
        'daily_change_pct': daily_change_pct,
        'above_sma50': bool(price > sma50),
        'above_sma200': bool(price > sma200),
        'regime': regime,
        'regime_label': label,
        # 半倉試注子狀態預設值，由 apply_probe_state() 喺廣度計完之後填入
        'probe_active': False,
        'probe_label': None,
        'probe_signals': {},
        'probe_signal_count': 0,
        'probe_candidate': None,
        'probe_guidance': None,
    }


def evaluate_eligibility(item: dict) -> tuple[bool, str]:
    dollar_vol_20 = float(item.get('dollar_vol_20') or 0)
    acc_dist = item.get('acc_dist') or 'C'
    d200 = float(item.get('d200') or 0)
    d20 = float(item.get('d20') or 0)
    rsi = float(item.get('rsi') or 50)
    rr_ratio = float(item.get('rr_ratio') or 0)
    daily_change = float(item.get('daily_change') or 0)
    dist_52w_high = float(item['dist_52w_high'] if item.get('dist_52w_high') is not None else 0.0)
    dist_52w_low = float(item['dist_52w_low'] if item.get('dist_52w_low') is not None else 50.0)

    if daily_change > 8:
        return False, '待確認'
    if dollar_vol_20 < 20_000_000:
        return False, ''
    if acc_dist == 'E':
        return False, ''
    if d200 < -4:
        return False, ''
    if not (d20 < 12 and rsi < 73.0):
        return False, ''
    if rr_ratio < 1.8:
        return False, ''
    if dist_52w_high < -30.0:
        return False, ''
    if dist_52w_low < 8.0:
        return False, ''
    return True, ''


ACTIONABLE_TAGS = ('口袋支點', '回踩', '收斂待破', '極致量縮', '放量突破', '超賣吸籌')


def compute_setup_tags(item: dict) -> str:
    """為全市場每一隻股票計算客觀技術形態標籤"""
    d20 = float(item.get('d20') or 0)
    d50 = float(item.get('d50') or 0)
    d200 = float(item.get('d200') or 0)
    rsi = float(item.get('rsi') or 50)
    acc_dist = item.get('acc_dist') or 'C'
    position = item.get('position') or ''
    vol_ratio = float(item.get('vol_ratio') or 1.0)
    daily_change = float(item.get('daily_change') or 0)
    is_pocket_pivot = bool(item.get('is_pocket_pivot'))
    is_vdu = bool(item.get('is_vdu'))

    if daily_change > 8.0:
        return '待確認'

    tags = []
    if is_pocket_pivot and (-2.5 <= d20 <= 6.0) and d50 >= 0 and d200 >= 0 and acc_dist in ('A', 'B'):
        tags.append('口袋支點')
    if (-2.5 <= d20 <= 3.5) and d50 >= 0 and d200 >= 0 and acc_dist in ('A', 'B'):
        tags.append('回踩')
    if abs(d20) <= 3.5 and d200 >= 3 and (vol_ratio < 1.1 or is_vdu):
        tags.append('收斂待破')
    if is_vdu and abs(d20) <= 3.5:
        tags.append('極致量縮')
    if (2.5 <= d20 < 10.0) and vol_ratio >= 1.15 and daily_change > 0 and acc_dist in ('A', 'B'):
        tags.append('放量突破')
    if position == '超賣' and acc_dist in ('A', 'B') and d200 >= -4:
        tags.append('超賣吸籌')

    if tags:
        return '·'.join(tags)

    if d20 >= 10.0 or rsi >= 74.0:
        return '強勢延伸'
    elif d20 >= 3.0 and d50 >= 0 and d200 >= 0 and acc_dist in ('A', 'B', 'C'):
        return '順勢多頭'
    elif d20 >= 2.0 and d200 < 0:
        return '均線反彈'
    elif -2.5 <= d20 <= 3.5 and d200 >= 0:
        return '均線整固'
    elif d20 < -2.5 and d200 >= 0:
        return '回調尋底'
    else:
        return '弱勢整理'


def has_actionable_setup(tag: str) -> bool:
    return any(k in (tag or '') for k in ACTIONABLE_TAGS)


def watch_sort_key(item: dict) -> tuple:
    tag = item.get('setup_tag') or ''
    has_priority = 0 if any(k in tag for k in ('口袋支點', '回踩', '收斂待破', '放量突破')) else 1
    pocket_bonus = 0 if '口袋支點' in tag else 1
    chip = CHIP_ORDER.get(item.get('acc_dist', 'C'), 9)
    smooth_bonus = 0 if item.get('is_smooth') else 1
    rr = -float(item.get('rr_ratio') or 0)
    score = -float(item.get('score') or 0)
    ticker = item.get('ticker') or ''
    return (has_priority, pocket_bonus, chip, smooth_bonus, rr, score, ticker)


def apply_watchlist_layer(raw_list: list[dict], market: dict) -> None:
    """為全部股票賦予形態標籤，並從過閘、無臨近財報且具明確買點形態的股票中選出 TOP 5 推薦"""
    recommended_items = []
    for item in raw_list:
        ok, fail_tag = evaluate_eligibility(item)
        tag = fail_tag if fail_tag else compute_setup_tags(item)
        item['setup_tag'] = tag
        is_actionable = ok and has_actionable_setup(tag)
        item['eligible'] = is_actionable
        if is_actionable:
            # 7 日內公佈業績 (event == 'Block') 自動排除出 TOP 5 推薦，避免業績跳空地雷
            is_rec = (
                item.get('acc_dist') in ('A', 'B')
                and float(item.get('score', 0)) > 0
                and item.get('event') != 'Block'
            )
            item['is_recommended'] = is_rec
            if is_rec:
                recommended_items.append(item)
            else:
                item['watch_rank'] = None
        else:
            item['is_recommended'] = False
            item['watch_rank'] = None

    recommended_items.sort(key=watch_sort_key)
    for idx, item in enumerate(recommended_items, 1):
        if idx <= 5:
            item['watch_rank'] = idx
        else:
            item['watch_rank'] = None


# ---------------------------------------------------------------------------
# 市場廣度與板塊輪動統計 (Market Breadth & Sector Rotation)
# ---------------------------------------------------------------------------

def _build_sector_rotation(raw_list: list[dict], field: str, spy_ret_20d: float = 0.0) -> list[dict]:
    sec_map: dict[str, list[dict]] = defaultdict(list)
    for x in raw_list:
        sec_map[x.get(field) or '綜合 / 其他'].append(x)

    rotation = []
    for sec, members in sec_map.items():
        n = len(members)
        if n == 0:
            continue
        avg_chg = round(sum(float(m.get('daily_change') or 0) for m in members) / n, 2)
        ab_pct = round(sum(1 for m in members if m.get('acc_dist') in ('A', 'B')) / n * 100, 1)
        a20_pct = round(sum(1 for m in members if float(m.get('d20') or 0) >= 0) / n * 100, 1)
        a50_pct = round(sum(1 for m in members if float(m.get('d50') or 0) >= 0) / n * 100, 1)
        a200_pct = round(sum(1 for m in members if float(m.get('d200') or 0) >= 0) / n * 100, 1)
        mom_5d_vals = [float(m['ret_5d']) for m in members if m.get('ret_5d') is not None]
        ret_20d_vals = [float(m['ret_20d']) for m in members if m.get('ret_20d') is not None]
        avg_5d = round(sum(mom_5d_vals) / len(mom_5d_vals), 2) if mom_5d_vals else avg_chg
        avg_20d = round(sum(ret_20d_vals) / len(ret_20d_vals), 2) if ret_20d_vals else 0.0
        rs_20d = round(avg_20d - spy_ret_20d, 2)
        leaders = sorted(members, key=lambda m: float(m.get('score') or 0), reverse=True)[:3]
        rotation.append({
            'sector': sec,
            'count': n,
            'avg_change': avg_chg,
            'ab_pct': ab_pct,
            'above_20ma_pct': a20_pct,
            'above_50ma_pct': a50_pct,
            'above_200ma_pct': a200_pct,
            'momentum_5d': avg_5d,
            'avg_ret_20d': avg_20d,
            'rs_vs_spy_20d': rs_20d,
            'top_tickers': [m.get('ticker') for m in leaders if m.get('ticker')],
        })

    rotation.sort(key=lambda s: (s['avg_change'], s['ab_pct']), reverse=True)
    return rotation


def compute_market_breadth_and_sectors(
    raw_list: list[dict],
    spy_ret_20d: float = 0.0,
) -> tuple[dict, list[dict], list[dict]]:
    total = len(raw_list)
    if total == 0:
        return {}, [], []

    above_20 = sum(1 for x in raw_list if float(x.get('d20') or 0) >= 0)
    above_50 = sum(1 for x in raw_list if float(x.get('d50') or 0) >= 0)
    above_200 = sum(1 for x in raw_list if float(x.get('d200') or 0) >= 0)
    up_count = sum(1 for x in raw_list if float(x.get('daily_change') or 0) > 0)
    down_count = sum(1 for x in raw_list if float(x.get('daily_change') or 0) < 0)
    acc_ab = sum(1 for x in raw_list if x.get('acc_dist') in ('A', 'B'))

    breadth = {
        'total': total,
        'above_20ma_pct': round(above_20 / total * 100, 1),
        'above_50ma_pct': round(above_50 / total * 100, 1),
        'above_200ma_pct': round(above_200 / total * 100, 1),
        'up_count': up_count,
        'down_count': down_count,
        'acc_ab_count': acc_ab,
    }

    sector_rotation = _build_sector_rotation(raw_list, 'sector', spy_ret_20d)
    gics_sector_rotation = _build_sector_rotation(raw_list, 'gics_sector', spy_ret_20d)
    return breadth, sector_rotation, gics_sector_rotation


# ---------------------------------------------------------------------------
# Top 5 歷史戰績自動追蹤 (history_picks.json)
# ---------------------------------------------------------------------------

def update_history_picks(
    raw_list: list[dict],
    market_date: str,
    market_regime: str,
    history_path: str = 'history_picks.json',
) -> dict:
    """每日追加 Top 5 推薦記錄並自動追蹤過去推薦的 5日/10日/整體回報與勝率"""
    price_map = {x['ticker']: x for x in raw_list}

    history: dict[str, Any] = {'updated_at': market_date, 'summary': {}, 'records': []}
    if os.path.exists(history_path):
        try:
            with open(history_path, 'r', encoding='utf-8') as f:
                loaded = json.load(f)
                if isinstance(loaded, dict) and isinstance(loaded.get('records'), list):
                    history = loaded
        except Exception:
            pass

    records: list[dict] = history.get('records', [])

    # 1. 更新歷史記錄的最新價格與狀態（嚴格單調遞增：防止舊日期回退重複累加 days_held）
    cur_md = parse_iso_date(market_date)
    for rec in records:
        rec_md_str = rec.get('market_date') or ''
        rec_md = parse_iso_date(rec_md_str)
        if rec_md_str == market_date or (cur_md and rec_md and cur_md <= rec_md):
            continue
        last_tracked_str = rec.get('last_tracked_date') or rec_md_str
        last_md = parse_iso_date(last_tracked_str)
        if cur_md and last_md and cur_md <= last_md:
            # 遇到較舊交易日，跳過避免污染回報與持有天數
            continue
        true_days_held = count_weekdays_between(rec_md_str, market_date)
        for p in rec.get('picks', []):
            cur = price_map.get(p['ticker'])
            if not cur:
                continue
            latest_price = float(cur['price'])
            entry_price = float(p['entry_price'])
            if entry_price <= 0:
                continue
            ret_pct = round(((latest_price - entry_price) / entry_price) * 100, 2)
            p['latest_price'] = latest_price
            p['return_pct'] = ret_pct
            p['max_return_pct'] = round(max(float(p.get('max_return_pct', ret_pct)), ret_pct), 2)
            p['days_held'] = true_days_held
            if p.get('days_held') >= 5 and p.get('return_5d') is None:
                p['return_5d'] = ret_pct
            if p.get('days_held') >= 10 and p.get('return_10d') is None:
                p['return_10d'] = ret_pct
            if p.get('status', 'OPEN') == 'OPEN':
                if latest_price >= float(p.get('target_price', 1e9)):
                    p['status'] = 'TARGET_HIT'
                elif latest_price <= float(p.get('stop_loss', 0)):
                    p['status'] = 'STOP_HIT'
        rec['last_tracked_date'] = market_date

    # 2. 寫入或更新今日 Top 5 記錄
    top5 = sorted(
        [x for x in raw_list if x.get('watch_rank') is not None],
        key=lambda x: x['watch_rank'],
    )
    today_picks = [
        {
            'watch_rank': x['watch_rank'],
            'ticker': x['ticker'],
            'sector': x['sector'],
            'setup_tag': x['setup_tag'],
            'acc_dist': x['acc_dist'],
            'entry_price': float(x['price']),
            'stop_loss': float(x['stop_loss']),
            'target_price': float(x['resistance']),
            'rr_ratio': float(x['rr_ratio']),
            'latest_price': float(x['price']),
            'return_pct': 0.0,
            'max_return_pct': 0.0,
            'days_held': 0,
            'return_5d': None,
            'return_10d': None,
            'status': 'OPEN',
        }
        for x in top5
    ]

    existing_idx = next(
        (i for i, r in enumerate(records) if r.get('market_date') == market_date),
        None,
    )
    new_rec = {
        'market_date': market_date,
        'market_regime': market_regime,
        'last_tracked_date': market_date,
        'picks': today_picks,
    }
    if existing_idx is not None:
        records[existing_idx] = new_rec
    elif today_picks:
        records.insert(0, new_rec)

    # 保留最近 90 個交易日
    records.sort(key=lambda r: r.get('market_date', ''), reverse=True)
    records = records[:90]

    # 3. 彙總績效指標
    all_picks = [p for r in records for p in r.get('picks', [])]
    eval_picks = [p for p in all_picks if int(p.get('days_held', 0)) >= 1]
    picks_5d = [p for p in all_picks if p.get('return_5d') is not None]
    picks_10d = [p for p in all_picks if p.get('return_10d') is not None]

    def _stats(items: list[dict], key: str) -> tuple[float | None, float | None]:
        if not items:
            return None, None
        wins = sum(1 for i in items if float(i[key]) > 0)
        avg = sum(float(i[key]) for i in items) / len(items)
        return round(wins / len(items) * 100, 1), round(avg, 2)

    wr_all, avg_all = _stats(eval_picks, 'return_pct')
    wr_5d, avg_5d = _stats(picks_5d, 'return_5d')
    wr_10d, avg_10d = _stats(picks_10d, 'return_10d')

    # 按形態分類統計
    setup_buckets: dict[str, list[float]] = defaultdict(list)
    for p in eval_picks:
        tag = p.get('setup_tag') or ''
        for core in ACTIONABLE_TAGS:
            if core in tag:
                setup_buckets[core].append(float(p['return_pct']))
    by_setup = {}
    for k, vals in setup_buckets.items():
        by_setup[k] = {
            'count': len(vals),
            'win_rate': round(sum(1 for v in vals if v > 0) / len(vals) * 100, 1),
            'avg_return': round(sum(vals) / len(vals), 2),
        }

    history = {
        'updated_at': market_date,
        'summary': {
            'total_days': len(records),
            'total_picks': len(all_picks),
            'evaluated_picks': len(eval_picks),
            'win_rate': wr_all,
            'avg_return': avg_all,
            'win_rate_5d': wr_5d,
            'avg_return_5d': avg_5d,
            'win_rate_10d': wr_10d,
            'avg_return_10d': avg_10d,
            'target_hit_count': sum(1 for p in all_picks if p.get('status') == 'TARGET_HIT'),
            'stop_hit_count': sum(1 for p in all_picks if p.get('status') == 'STOP_HIT'),
            'by_setup': by_setup,
        },
        'records': records,
    }

    atomic_write_json(history_path, history, indent=2)
    return history


# ---------------------------------------------------------------------------
# 半倉試注 (Probe) 子狀態：閘門關但出現反轉跡象時嘅有限試注
# ---------------------------------------------------------------------------
# 規則（2026-12-18 加入）：regime 本身唔變（開/半倉/關照舊以 SPY vs 200MA 定）。
# 當 regime == 'closed'（SPY 低於 200MA），以下三個反轉訊號至少兩個同時成立，
# 先觸發「半倉試注」子狀態：
#   A. SPY 企返上 50MA（above_sma50）
#   B. 市場廣度轉強：上升股票多過下跌股票，且 >=50% 股票企上 20MA
#   C. SPY 單日升幅 >= +1.5%
# 觸發後指引：只用正常注碼 1/4 至 1/2、只揀 TOP 5 入面結構最完整嗰隻
# （filter_status == '確認' 優先，其次籌碼級別，再其次綜合分）、
# 止蝕照系統位唔放寬、試注跌穿止蝕就停手唔加注溝淡。
# 冇「確認」候選時 probe_candidate 為 None，即係觸發咗都冇得試注。
# 注意：試注只係介面指引，唔會改 futu_signals 嘅 allow_new_entries / position_scale，
# 唔會自動落單。
PROBE_MIN_SIGNALS = 2
PROBE_BREADTH_ABOVE_20MA_MIN_PCT = 50.0
PROBE_SPY_DAILY_CHANGE_MIN_PCT = 1.5
PROBE_POSITION_SCALE_MIN = 0.25
PROBE_POSITION_SCALE_MAX = 0.5


def apply_probe_state(market: dict, breadth: dict, raw_list: list[dict]) -> dict:
    """喺廣度計完之後，判斷半倉試注子狀態並寫入 market dict（原地修改並回傳）。"""
    signals = {
        'spy_above_sma50': bool(market.get('above_sma50')),
        'breadth_strong': bool(
            breadth
            and int(breadth.get('up_count') or 0) > int(breadth.get('down_count') or 0)
            and float(breadth.get('above_20ma_pct') or 0) >= PROBE_BREADTH_ABOVE_20MA_MIN_PCT
        ),
        'spy_big_up_day': bool(
            float(market.get('daily_change_pct') or 0) >= PROBE_SPY_DAILY_CHANGE_MIN_PCT
        ),
    }
    signal_count = sum(1 for v in signals.values() if v)
    probe_active = market.get('regime') == 'closed' and signal_count >= PROBE_MIN_SIGNALS

    candidate = None
    if probe_active:
        top5 = [x for x in raw_list if x.get('watch_rank') is not None]
        confirmed = [x for x in top5 if x.get('filter_status') == '確認']
        if confirmed:
            best = min(
                confirmed,
                key=lambda x: (
                    CHIP_ORDER.get(x.get('acc_dist', 'C'), 9),
                    -float(x.get('score') or 0),
                    x.get('ticker') or '',
                ),
            )
            candidate = {
                'ticker': best.get('ticker'),
                'watch_rank': best.get('watch_rank'),
                'price': best.get('price'),
                'support': best.get('support'),
                'stop_loss': best.get('stop_loss'),
                'resistance': best.get('resistance'),
                'rr_ratio': best.get('rr_ratio'),
                'acc_dist': best.get('acc_dist'),
                'setup_tag': best.get('setup_tag'),
                'score': best.get('score'),
            }

    market['probe_active'] = probe_active
    market['probe_label'] = '半倉試注' if probe_active else None
    market['probe_signals'] = signals
    market['probe_signal_count'] = signal_count
    market['probe_candidate'] = candidate
    market['probe_guidance'] = (
        {
            'position_scale_min': PROBE_POSITION_SCALE_MIN,
            'position_scale_max': PROBE_POSITION_SCALE_MAX,
            'rule': '只用正常注碼 1/4 至 1/2，只揀試注候選一隻，止蝕照系統位唔放寬，跌穿止蝕停手唔加注。',
        }
        if probe_active
        else None
    )
    return market


# ---------------------------------------------------------------------------
# 富途 OpenAPI 自動交易訊號匯出 (futu_signals.json)
# ---------------------------------------------------------------------------

def build_futu_signals(
    raw_list: list[dict],
    market: dict,
    market_date: str,
    updated_at: str,
    output_path: str = 'futu_signals.json',
) -> dict:
    """輸出結構化訊號檔，供後續接駁本地 Futu OpenD / futu-api 自動下單"""
    regime = market.get('regime', 'half')
    position_scale = 1.0 if regime == 'open' else (0.5 if regime == 'half' else 0.0)

    top5 = sorted(
        [x for x in raw_list if x.get('watch_rank') is not None],
        key=lambda x: x['watch_rank'],
    )

    signals = []
    for x in top5:
        futu_code = 'US.' + x['ticker'].replace('-', '.')
        signals.append({
            'watch_rank': x['watch_rank'],
            'ticker': x['ticker'],
            'futu_code': futu_code,
            'action': 'BUY',
            'order_type': 'LIMIT',
            'time_in_force': 'GTC',
            'session': 'RTH',
            'reference_price': x['price'],
            'entry_limit_low': x['support'],
            'entry_limit_high': x['price'],
            'stop_loss_trigger': x['stop_loss'],
            'stop_limit_price': x['stop_limit_price'],
            'trailing_stop_pct': x['trailing_stop_pct'],
            'trailing_stop_amt': x['trailing_stop_amt'],
            'take_profit': x['resistance'],
            'rr_ratio': x['rr_ratio'],
            'atr14': x['atr14'],
            'default_risk_pct': 0.5,
            'setup_tag': x['setup_tag'],
            'acc_dist': x['acc_dist'],
            'event': x['event'],
            'days_to_earnings': x.get('days_to_earnings'),
        })

    payload = {
        'schema_version': SCHEMA_VERSION,
        'generated_at': updated_at,
        'market_date': market_date,
        'market_regime': regime,
        'market_regime_label': market.get('regime_label', '半倉'),
        'position_scale': position_scale,
        'allow_new_entries': position_scale > 0,
        # 半倉試注只作資訊顯示：唔改 position_scale / allow_new_entries，唔自動落單
        'probe_active': bool(market.get('probe_active')),
        'probe_candidate': market.get('probe_candidate'),
        'probe_guidance': market.get('probe_guidance'),
        'signals': signals,
    }

    atomic_write_json(output_path, payload, indent=2)
    return payload


def normalize_ohlc_index(df: pd.DataFrame | None) -> pd.DataFrame | None:
    """將 DatetimeIndex 正規化為無時區午夜日期，保留最新有效 Close 列並排序。"""
    if df is None or df.empty or 'Close' not in df.columns:
        return None
    out = df.copy()
    try:
        idx = pd.to_datetime(out.index)
        if getattr(idx, 'tz', None) is not None:
            idx = idx.tz_localize(None)
        out.index = idx.normalize()
    except Exception:
        return None
    out = out[pd.to_numeric(out['Close'], errors='coerce').notna()]
    out = out[out['Close'].astype(float) > 0]
    if out.empty:
        return None
    out = out[~out.index.duplicated(keep='last')].sort_index()
    return out


def df_last_date_str(df: pd.DataFrame | None) -> str:
    if df is None or df.empty:
        return ''
    last_idx = df.index[-1]
    return last_idx.strftime('%Y-%m-%d') if hasattr(last_idx, 'strftime') else str(last_idx)[:10]


def merge_latest_bar(base_df: pd.DataFrame | None, patch_df: pd.DataFrame | None) -> pd.DataFrame | None:
    """將 period='1d' 補抓到的有效最新 K 線合併入歷史 DataFrame。"""
    base_n = normalize_ohlc_index(base_df)
    patch_n = normalize_ohlc_index(patch_df)
    if base_n is None:
        return patch_n
    if patch_n is None:
        return base_n
    base_last = base_n.index[-1]
    newer = patch_n[patch_n.index >= base_last]
    if newer.empty:
        return base_n
    # 只保留共同欄位避免 dtype/欄位錯位
    cols = [c for c in base_n.columns if c in newer.columns]
    if 'Close' not in cols:
        return base_n
    merged = pd.concat([base_n[cols], newer[cols]], axis=0)
    merged = merged[~merged.index.duplicated(keep='last')].sort_index()
    return merged


def patch_stale_tickers_with_1d(
    all_raw_dfs: dict[str, pd.DataFrame],
    expected_date: str,
    auto_adjust: bool = True,
    chunk_size: int = 100,
) -> int:
    """
    修復 yfinance 近期重大 Bug (ranaroussi/yfinance#2925 / 2026-12):
    當 period='1y' 把最新已收市交易日之 OHLC 回傳為 NaN（只剩 Volume）並被 dropna 剔除時，
    獨立用 period='1d' 補抓即可取回完整有效 OHLC。
    """
    if yf is None or not expected_date:
        return 0
    stale_tickers = [
        t for t, df in all_raw_dfs.items()
        if df_last_date_str(df) < expected_date
    ]
    if not stale_tickers:
        return 0

    print(
        f'偵測到 {len(stale_tickers)} 隻標的最新日期早於預期交易日 {expected_date}，'
        f'啟動 period="1d" 補抓機制...'
    )
    patched = 0
    for i in range(0, len(stale_tickers), chunk_size):
        chunk = stale_tickers[i : i + chunk_size]
        try:
            patch_data = yf.download(
                tickers=chunk,
                period='1d',
                interval='1d',
                threads=True,
                auto_adjust=auto_adjust,
                progress=False,
            )
            for t in chunk:
                patch_df = extract_ticker_df(patch_data, t, len(chunk))
                if patch_df is None or patch_df.empty:
                    continue
                old_last = df_last_date_str(all_raw_dfs.get(t))
                merged = merge_latest_bar(all_raw_dfs.get(t), patch_df)
                new_last = df_last_date_str(merged)
                if merged is not None and new_last > old_last:
                    all_raw_dfs[t] = merged
                    patched += 1
        except Exception as e:
            print(f'  period="1d" 補抓批次異常: {e}')
    print(f'period="1d" 補抓完成：成功更新 {patched} / {len(stale_tickers)} 隻標的！')
    return patched


def fetch_spy_market(expected_date: str = '') -> tuple[dict, str, pd.DataFrame | None]:
    print('正在下載 SPY 大市閘數據...')
    if yf is None:
        raise RuntimeError('yfinance not installed')
    spy_data = yf.download(
        tickers='SPY',
        period='1y',
        interval='1d',
        threads=False,
        auto_adjust=True,
        progress=False,
    )
    spy_df = normalize_ohlc_index(extract_ticker_df(spy_data, 'SPY', 1))
    if expected_date and df_last_date_str(spy_df) < expected_date:
        try:
            spy_1d = yf.download(
                tickers='SPY',
                period='1d',
                interval='1d',
                threads=False,
                auto_adjust=True,
                progress=False,
            )
            spy_df = merge_latest_bar(spy_df, extract_ticker_df(spy_1d, 'SPY', 1))
        except Exception as e:
            print(f'警告: SPY period="1d" 補抓失敗: {e}')
    if spy_df is None or len(spy_df) < 25:
        raise RuntimeError('SPY data too short for SMA200/D20')
    close_s = spy_df['Close'].dropna()
    mdate = close_s.index[-1].strftime('%Y-%m-%d') if hasattr(close_s.index[-1], 'strftime') else ''
    return compute_spy_regime(close_s), mdate, spy_df


def fetch_index_snapshot(symbol: str, label: str, expected_date: str = '') -> dict | None:
    """下載市場指數（如 Nasdaq ^IXIC、VIX ^VIX）最新點位與單日漲跌幅，並兼容 period='1d' 補抓。"""
    if yf is None:
        return None
    try:
        data = yf.download(
            tickers=symbol,
            period='1mo',
            interval='1d',
            threads=False,
            auto_adjust=False,
            progress=False,
        )
        df = normalize_ohlc_index(extract_ticker_df(data, symbol, 1))
        if expected_date and df_last_date_str(df) < expected_date:
            try:
                patch_data = yf.download(
                    tickers=symbol,
                    period='1d',
                    interval='1d',
                    threads=False,
                    auto_adjust=False,
                    progress=False,
                )
                df = merge_latest_bar(df, extract_ticker_df(patch_data, symbol, 1))
            except Exception:
                pass
        if df is None or len(df) < 1:
            return None
        closes = df['Close'].dropna()
        if len(closes) < 1:
            return None
        price = float(closes.iloc[-1])
        prev = float(closes.iloc[-2]) if len(closes) >= 2 else price
        chg_pct = round(((price - prev) / prev) * 100, 2) if prev else 0.0
        chg_pts = round(price - prev, 2)
        mdate = closes.index[-1].strftime('%Y-%m-%d') if hasattr(closes.index[-1], 'strftime') else ''
        return {
            'ticker': symbol,
            'label': label,
            'price': round(price, 2),
            'change': chg_pts,
            'daily_change_pct': chg_pct,
            'date': mdate,
        }
    except Exception as e:
        print(f'警告: 指數 {symbol} ({label}) 下載失敗: {e}')
        return None


def extract_ohlc_bars(df: pd.DataFrame, max_bars: int = 120) -> list[list[Any]]:
    """提取近 max_bars 日精簡 OHLCV 陣列：[date, open, high, low, close, volume]"""
    bars: list[list[Any]] = []
    if df is None or df.empty or 'Close' not in df.columns:
        return bars
    tail = df.tail(max_bars)
    has_open = 'Open' in tail.columns
    has_high = 'High' in tail.columns
    has_low = 'Low' in tail.columns
    has_vol = 'Volume' in tail.columns
    for idx, row in tail.iterrows():
        c = row.get('Close')
        if c is None or pd.isna(c):
            continue
        c_f = round(float(c), 2)
        o_f = round(float(row['Open']), 2) if has_open and not pd.isna(row['Open']) else c_f
        h_f = round(float(row['High']), 2) if has_high and not pd.isna(row['High']) else max(o_f, c_f)
        l_f = round(float(row['Low']), 2) if has_low and not pd.isna(row['Low']) else min(o_f, c_f)
        v_i = int(float(row['Volume'])) if has_vol and not pd.isna(row['Volume']) else 0
        d_str = idx.strftime('%Y-%m-%d') if hasattr(idx, 'strftime') else str(idx)[:10]
        bars.append([d_str, o_f, h_f, l_f, c_f, v_i])
    return bars


def _write_fallback_status(
    prev_payload: dict | None,
    checked_at_iso: str,
    market_close: dict[str, str],
    errors: list[str],
    warnings: list[str],
    cur_count: int = 0,
) -> None:
    prev_date = (prev_payload or {}).get('market_date', '') if isinstance(prev_payload, dict) else ''
    prev_upd = (
        (prev_payload or {}).get('updated_at_iso')
        or (prev_payload or {}).get('updated_at')
        or ''
    ) if isinstance(prev_payload, dict) else ''
    prev_count = len((prev_payload or {}).get('stocks') or []) if isinstance(prev_payload, dict) else 0
    status_payload = build_status_payload(
        data_status='fallback',
        is_fallback=True,
        market_date=prev_date,
        last_success_at=prev_upd,
        checked_at=checked_at_iso,
        stock_count=prev_count,
        prev_stock_count=cur_count,
        errors=errors,
        warnings=warnings,
        market_close=market_close,
        schema_version=SCHEMA_VERSION,
    )
    atomic_write_json('status.json', status_payload, indent=2)
    print('⚠️ 已保留上一份有效數據，並寫入備援警示至 status.json：', '; '.join(errors))


def main():
    if pd is None or (yf is None and not has_alpaca_credentials()):
        print("未安裝 pandas / yfinance，亦未設定 Alpaca 金鑰，請在具備網路與套件之環境執行。")
        return

    hk_tz = datetime.timezone(datetime.timedelta(hours=8))
    now_utc = datetime.datetime.now(datetime.timezone.utc)
    now_hk = now_utc.astimezone(hk_tz)
    today_date_str = now_hk.strftime('%Y-%m-%d')
    updated_at_iso = now_hk.strftime('%Y-%m-%d %H:%M HKT')
    market_close = compute_us_market_close_status(now_utc)
    expected_closed_date = expected_last_closed_trading_day(now_utc)
    prev_payload = load_json_safe('screener_data.json')

    print(
        f'開始更新 | 香港時間={updated_at_iso} | 美東狀態={market_close.get("label")} '
        f'({market_close.get("et_time")}) | 預期已收市交易日={expected_closed_date}'
    )

    tickers = get_sp500_tickers()
    if 'SPY' not in tickers:
        tickers = ['SPY'] + tickers

    all_raw_dfs: dict[str, pd.DataFrame] = {}
    data_provider = 'yfinance'
    provider_warnings: list[str] = []

    # 1. 主數據源：若已設定 Alpaca 金鑰，優先透過官方 SIP 合併行情批次抓取
    if has_alpaca_credentials():
        alpaca_dfs, alpaca_stats = fetch_alpaca_daily_dfs(
            tickers,
            now_utc=now_utc,
            lookback_days=385,
            chunk_size=30,
            feed='sip',
        )
        if alpaca_stats.get('fallback_to_iex'):
            provider_warnings.append('Alpaca SIP 暫無權限，本次已自動改用 IEX 數據源')
        if len(alpaca_dfs) >= 300:
            all_raw_dfs.update(alpaca_dfs)
            data_provider = f'alpaca_{alpaca_stats.get("feed", "sip")}'
            if alpaca_stats.get('errors'):
                provider_warnings.append(f'Alpaca 部分批次異常（共 {len(alpaca_stats["errors"])} 項）')
        else:
            err_detail = '; '.join((alpaca_stats.get('errors') or ['回傳筆數不足'])[:3])
            print(f'⚠️ Alpaca 回傳筆數不足 ({len(alpaca_dfs)})：{err_detail}，自動降級使用 yfinance...')
            provider_warnings.append(f'Alpaca 抓取不足 ({len(alpaca_dfs)} 隻)，已降級使用 yfinance')

    # 2. 備援／缺口補齊：對未取得之標的（或全量降級時）使用 yfinance + period='1d' 補抓
    missing_tickers = [t for t in tickers if t not in all_raw_dfs]
    if missing_tickers and yf is not None:
        is_gap_fill = len(all_raw_dfs) > 0
        if is_gap_fill:
            print(f'正在以 yfinance 補抓 Alpaca 缺少的 {len(missing_tickers)} 隻標的...')
        else:
            print(f'正在分批下載 {len(missing_tickers)} 隻股票數據 (含 SPY 大市指標，每批 100 隻)...')

        chunk_size = 100
        yf_dfs: dict[str, pd.DataFrame] = {}
        for i in range(0, len(missing_tickers), chunk_size):
            chunk = missing_tickers[i : i + chunk_size]
            if not is_gap_fill:
                print(f'  正在下載批次 {i // chunk_size + 1}/{(len(missing_tickers) - 1) // chunk_size + 1} ({len(chunk)} 隻)...')
            try:
                chunk_data = yf.download(
                    tickers=chunk,
                    period='1y',
                    interval='1d',
                    threads=True,
                    auto_adjust=True,
                    progress=False,
                )
                for t in chunk:
                    df_t = normalize_ohlc_index(extract_ticker_df(chunk_data, t, len(chunk)))
                    if df_t is not None and len(df_t) >= 20:
                        yf_dfs[t] = df_t
            except Exception as e:
                print(f'  批次異常 ({e})，逐隻嘗試備用下載...')
                for t in chunk:
                    try:
                        single_data = yf.download(
                            tickers=t,
                            period='1y',
                            interval='1d',
                            auto_adjust=True,
                            progress=False,
                        )
                        df_t = normalize_ohlc_index(extract_ticker_df(single_data, t, 1))
                        if df_t is not None and len(df_t) >= 20:
                            yf_dfs[t] = df_t
                    except Exception:
                        continue

        if yf_dfs:
            # 兩段式補抓：修復 yfinance period='1y' 把最新交易日 OHLC 回傳為 NaN 的 Bug
            patch_stale_tickers_with_1d(yf_dfs, expected_closed_date, auto_adjust=True, chunk_size=100)
            all_raw_dfs.update(yf_dfs)
            if is_gap_fill:
                data_provider = f'{data_provider}+yfinance'

    print(f'成功下載並解析 {len(all_raw_dfs)} / {len(tickers)} 隻股票數據！(主數據源={data_provider})')

    # 統計各個股最新交易日分佈，方便診斷是否有個別節點滯後
    date_counts = Counter(df_last_date_str(df) for df in all_raw_dfs.values() if df_last_date_str(df))
    majority_date, majority_count = ('', 0)
    if date_counts:
        majority_date, majority_count = date_counts.most_common(1)[0]
    print(f'個股最新交易日分佈 (前 3)：{date_counts.most_common(3)}')

    # 解析大市閘與最新美股交易日 (market_date)
    market_date = ''
    spy_df: pd.DataFrame | None = None
    spy_ret_20d = 0.0
    try:
        if 'SPY' in all_raw_dfs and len(all_raw_dfs['SPY']) >= 25:
            spy_df = all_raw_dfs['SPY']
            spy_close = spy_df['Close'].dropna()
            market = compute_spy_regime(spy_close)
            market_date = df_last_date_str(spy_df)
            if len(spy_close) >= 21 and float(spy_close.iloc[-21]) > 0:
                spy_ret_20d = round(
                    ((float(spy_close.iloc[-1]) - float(spy_close.iloc[-21])) / float(spy_close.iloc[-21])) * 100,
                    2,
                )
        else:
            market, market_date, spy_df = fetch_spy_market(expected_closed_date)
            if spy_df is not None and len(spy_df) >= 21:
                spy_close = spy_df['Close'].dropna()
                if float(spy_close.iloc[-21]) > 0:
                    spy_ret_20d = round(
                        ((float(spy_close.iloc[-1]) - float(spy_close.iloc[-21])) / float(spy_close.iloc[-21])) * 100,
                        2,
                    )
    except Exception as e:
        print(f'警告: SPY 大市閘下載失敗，預設半倉: {e}')
        market = {
            'ticker': 'SPY',
            'price': None,
            'sma200': None,
            'd20': None,
            'd50': None,
            'd200': None,
            'above_sma50': None,
            'above_sma200': None,
            'regime': 'half',
            'regime_label': '半倉',
            'error': str(e),
        }

    # 若 SPY 仍落後多數個股，明確紀錄警示
    if market_date and majority_date and market_date < majority_date and majority_count >= max(50, int(len(all_raw_dfs) * 0.5)):
        print(f'⚠️ 警告：SPY 日期 ({market_date}) 落後多數個股 ({majority_date}, {majority_count} 隻)')

    # 補充 Nasdaq 與 VIX 指標（同樣支援 period='1d' 補抓）
    market['nasdaq'] = fetch_index_snapshot('^IXIC', 'Nasdaq', expected_closed_date)
    market['vix'] = fetch_index_snapshot('^VIX', 'VIX', expected_closed_date)
    market['ret_20d'] = spy_ret_20d

    if not market_date:
        market_date = majority_date or today_date_str

    # 單調遞增日期防呆：任何情況下都拒絕舊交易日覆寫較新有效數據
    prev_market_date = prev_payload.get('market_date') if isinstance(prev_payload, dict) else None
    if prev_market_date and is_date_regression(market_date, prev_market_date):
        err_msg = (
            f'偵測到滯後交易日：SPY 抓到 {market_date}（多數個股={majority_date or "—"}, '
            f'預期={expected_closed_date}），早於既有最新數據 {prev_market_date}，已拒絕覆寫。'
        )
        _write_fallback_status(prev_payload, updated_at_iso, market_close, [err_msg], [], len(all_raw_dfs))
        return

    # 排程防呆：若已有同一交易日的「正式收市後」快照才跳過；若舊檔為盤中半日快照，則允許升級覆寫為正式收市價
    if os.environ.get('GITHUB_EVENT_NAME') == 'schedule':
        if should_skip_schedule_run(
            prev_payload,
            market_date,
            market_close.get('status', ''),
            SCHEMA_VERSION,
        ):
            print(
                f'美股最新交易日 ({market_date}) 已是正式收市數據 (v{SCHEMA_VERSION})，排程跳過重複寫入。'
            )
            return
        if isinstance(prev_payload, dict) and prev_payload.get('market_date') == market_date:
            prev_mc_status = (prev_payload.get('market_close') or {}).get('status')
            print(
                f'偵測到舊檔 {market_date} 為盤中/盤前快照 ({prev_mc_status})，'
                f'目前狀態為 {market_close.get("status")}，繼續更新為正式收市價！'
            )

    raw_list: list[dict] = []
    ohlc_map: dict[str, list[list[Any]]] = {}
    parse_failures: list[str] = []

    if spy_df is not None:
        spy_bars = extract_ohlc_bars(spy_df, max_bars=120)
        if spy_bars:
            ohlc_map['SPY'] = spy_bars

    for ticker, df in all_raw_dfs.items():
        if ticker == 'SPY':
            continue
        try:
            close_series = df['Close'].dropna()
            if len(close_series) < 20:
                parse_failures.append(f'{ticker}:收市價筆數不足')
                continue
            current_price = float(close_series.iloc[-1])
            prev_price = float(close_series.iloc[-2]) if len(close_series) >= 2 else current_price
            if prev_price <= 0 or current_price <= 0:
                parse_failures.append(f'{ticker}:無效價格')
                continue

            daily_change = round(((current_price - prev_price) / prev_price) * 100, 2)
            ret_5d = (
                round(((current_price - float(close_series.iloc[-6])) / float(close_series.iloc[-6])) * 100, 2)
                if len(close_series) >= 6 and float(close_series.iloc[-6]) > 0
                else daily_change
            )
            ret_20d = (
                round(((current_price - float(close_series.iloc[-21])) / float(close_series.iloc[-21])) * 100, 2)
                if len(close_series) >= 21 and float(close_series.iloc[-21]) > 0
                else round(((current_price - float(close_series.iloc[0])) / float(close_series.iloc[0])) * 100, 2)
            )
            sparkline_20 = [round(float(v), 2) for v in close_series.tail(20).tolist()]

            sma20 = float(close_series.rolling(20).mean().iloc[-1])
            sma50 = (
                float(close_series.rolling(50).mean().iloc[-1])
                if len(close_series) >= 50
                else float(close_series.mean())
            )
            sma200 = (
                float(close_series.rolling(200).mean().iloc[-1])
                if len(close_series) >= 200
                else float(close_series.mean())
            )

            d20 = round(((current_price - sma20) / sma20) * 100, 1)
            d50 = round(((current_price - sma50) / sma50) * 100, 1)
            d200 = round(((current_price - sma200) / sma200) * 100, 1)

            rsi = compute_rsi(close_series, 14)
            position = classify_position(d20, rsi)

            acc_dist = compute_acc_dist(df)
            sector = get_sector(ticker)
            gics_sector = get_gics_sector(ticker)
            company_name = get_company_name(ticker)

            low_20d = (
                float(df['Low'].tail(20).min())
                if 'Low' in df.columns
                else current_price * 0.95
            )
            high_20d = (
                float(df['High'].tail(20).max())
                if 'High' in df.columns
                else current_price * 1.05
            )
            supports = [
                s for s in [sma20, sma50, low_20d] if s < current_price * 0.999
            ]
            support_val = round(
                max(supports) if supports else current_price * 0.96, 2
            )
            stop_loss_val = round(support_val * 0.98, 2)

            # ATR(14) 與富途止蝕限價單 / 追蹤止蝕單參數
            atr14 = compute_atr14(df, current_price, 14)
            atr_pct = round((atr14 / current_price) * 100, 2) if current_price > 0 else 2.5
            stop_limit_price = round(stop_loss_val * 0.996, 2)
            trailing_stop_pct = round(min(max(atr_pct * 1.5, 2.0), 12.0), 1)
            trailing_stop_amt = round(atr14 * 1.5, 2)

            swing_range = max(high_20d - low_20d, current_price * 0.08)
            if current_price >= high_20d * 0.98:
                resistance_val = round(current_price + swing_range, 2)
            else:
                resistance_val = round(max(high_20d, current_price + swing_range * 0.5), 2)

            risk = max(current_price - stop_loss_val, 0.01)
            reward = max(resistance_val - current_price, 0.01)
            rr_ratio = round(reward / risk, 1)

            event_status = 'Clear'
            event_date = ''
            category = classify_category(ticker, d50, d200, event_status)

            # 波動率代理指標（依乖離率估算，非真實期權 IV）
            iv_val = round(35.0 + abs(d20) * 1.4, 1)
            iv_level = (
                '極平'
                if iv_val < 25
                else (
                    '偏平'
                    if iv_val < 38
                    else (
                        '中性'
                        if iv_val < 55
                        else ('偏貴' if iv_val < 70 else '極貴')
                    )
                )
            )

            vol_ratio = 1.0
            dollar_vol_20 = 0.0
            try:
                if 'Volume' in df.columns:
                    vol_series = df['Volume'].dropna()
                    if len(vol_series) >= 2:
                        today_vol = float(vol_series.iloc[-1])
                        prior = vol_series.iloc[:-1].tail(20)
                        mean_prior = float(prior.mean()) if len(prior) > 0 else 0.0
                        if mean_prior > 0 and today_vol == today_vol:
                            vol_ratio = today_vol / mean_prior
                        else:
                            vol_ratio = 1.0
                    dv = (df['Close'] * df['Volume']).dropna().tail(20)
                    if len(dv) > 0:
                        dollar_vol_20 = float(dv.mean())
            except Exception:
                vol_ratio = 1.0
                dollar_vol_20 = 0.0

            high_52w = float(df['High'].tail(252).max()) if 'High' in df.columns else current_price * 1.05
            low_52w = float(df['Low'].tail(252).min()) if 'Low' in df.columns else current_price * 0.7
            dist_52w_high = round(((current_price - high_52w) / high_52w) * 100, 1)
            dist_52w_low = round(((current_price - low_52w) / low_52w) * 100, 1)

            is_pocket_pivot = False
            try:
                if 'Volume' in df.columns and len(df) >= 11:
                    c_list = df['Close'].tail(11).tolist()
                    v_list = df['Volume'].tail(11).tolist()
                    down_vols = [v_list[i] for i in range(1, len(c_list) - 1) if c_list[i] < c_list[i - 1]]
                    max_down = max(down_vols) if down_vols else 0.0
                    today_v = float(v_list[-1])
                    if daily_change >= 0.5 and vol_ratio >= 1.05 and max_down > 0 and today_v > max_down:
                        is_pocket_pivot = True
            except Exception:
                is_pocket_pivot = False

            is_vdu = bool(vol_ratio <= 0.65 and abs(d20) <= 3.5)

            is_smooth = False
            try:
                if len(df) >= 60:
                    pos_ratio = (df['Close'].pct_change().tail(60) > 0).mean()
                    is_smooth = bool(pos_ratio >= 0.52)
            except Exception:
                is_smooth = False

            bars = extract_ohlc_bars(df, max_bars=120)
            if bars:
                ohlc_map[ticker] = bars

            raw_list.append({
                'ticker': ticker,
                'name': company_name,
                'price': round(current_price, 2),
                'daily_change': daily_change,
                'ret_5d': ret_5d,
                'ret_20d': ret_20d,
                'sparkline_20': sparkline_20,
                'category': category,
                'position': position,
                'sector': sector,
                'gics_sector': gics_sector,
                'acc_dist': acc_dist,
                'support': support_val,
                'stop_loss': stop_loss_val,
                'stop_limit_price': stop_limit_price,
                'atr14': atr14,
                'atr_pct': atr_pct,
                'trailing_stop_pct': trailing_stop_pct,
                'trailing_stop_amt': trailing_stop_amt,
                'resistance': resistance_val,
                'rr_ratio': rr_ratio,
                'd20': d20,
                'd50': d50,
                'd200': d200,
                'rsi': rsi,
                'iv': iv_val,
                'iv_level': iv_level,
                'iv_is_proxy': True,
                'event': event_status,
                'event_date': event_date,
                'days_to_earnings': None,
                'vol_ratio': round(vol_ratio, 3),
                'dollar_vol_20': round(dollar_vol_20, 2),
                'updated_at': today_date_str,
                'high_52w': round(high_52w, 2),
                'low_52w': round(low_52w, 2),
                'dist_52w_high': dist_52w_high,
                'dist_52w_low': dist_52w_low,
                'is_pocket_pivot': is_pocket_pivot,
                'is_vdu': is_vdu,
                'is_smooth': is_smooth,
            })
        except Exception as exc:
            parse_failures.append(f'{ticker}:{type(exc).__name__}')
            continue

    if parse_failures:
        print(f'⚠️ 解析異常股票共 {len(parse_failures)} 隻：{", ".join(parse_failures[:15])}')

    if len(raw_list) == 0:
        _write_fallback_status(
            prev_payload,
            updated_at_iso,
            market_close,
            ['未能成功解析任何個股數據'],
            [],
            0,
        )
        return

    # 第二輪：同板塊相對強度 sector_pct 與打分
    sector_groups: dict[str, list[dict]] = defaultdict(list)
    for item in raw_list:
        sector_groups[item['sector']].append(item)

    for sector, members in sector_groups.items():
        n = len(members)
        if n <= 1:
            for m in members:
                m['sector_pct'] = 0.5
        else:
            ordered = sorted(members, key=lambda x: x['daily_change'])
            min_c = ordered[0]['daily_change']
            max_c = ordered[-1]['daily_change']
            if min_c == max_c:
                for m in members:
                    m['sector_pct'] = 0.5
            else:
                for i, m in enumerate(ordered):
                    m['sector_pct'] = round(i / (n - 1), 4)

    for item in raw_list:
        filter_status, setup, oi_status, score = determine_advanced_metrics(
            item['d20'],
            item['d50'],
            item['d200'],
            item['rsi'],
            item['daily_change'],
            item['event'],
            item['acc_dist'],
            item['position'],
            item['vol_ratio'],
            item['sector_pct'],
            item['dollar_vol_20'],
        )
        item['filter_status'] = filter_status
        item['setup'] = setup
        item['oi_status'] = oi_status
        item['score'] = score

    raw_list.sort(key=lambda x: x['score'], reverse=True)
    for idx, item in enumerate(raw_list):
        item['rank'] = idx + 1

    # 第三輪：初次計算形態買點 -> 為前 30 隻候選股補抓財報日 -> 重新選出最終 TOP 5（排除 7 日內業績股）
    apply_watchlist_layer(raw_list, market)
    try:
        ref_d = datetime.date.fromisoformat(market_date)
    except Exception:
        ref_d = now_hk.date()
    enrich_candidates_with_earnings(raw_list, ref_d, max_check=30)
    apply_watchlist_layer(raw_list, market)

    # 第四輪：計算市場廣度與板塊輪動（同時輸出主題板塊與官方 GICS 板塊）
    breadth, sector_rotation, gics_sector_rotation = compute_market_breadth_and_sectors(raw_list, spy_ret_20d)
    apply_probe_state(market, breadth, raw_list)

    payload = {
        'schema_version': SCHEMA_VERSION,
        'data_provider': data_provider,
        'updated_at': today_date_str,
        'updated_at_iso': updated_at_iso,
        'market_date': market_date,
        'market_close': market_close,
        'data_status': 'ok',
        'is_fallback': False,
        'validation_warnings': [],
        'market': market,
        'breadth': breadth,
        'sector_rotation': sector_rotation,
        'gics_sector_rotation': gics_sector_rotation,
        'stocks': raw_list,
    }

    # 第五輪：寫入前執行嚴格 Schema 驗證
    is_valid, val_errors, val_warnings = validate_payload(payload, prev_payload)
    if provider_warnings:
        val_warnings = provider_warnings + val_warnings
    if parse_failures:
        val_warnings.append(f'有 {len(parse_failures)} 隻個股解析失敗已略過')

    if not is_valid:
        _write_fallback_status(
            prev_payload,
            updated_at_iso,
            market_close,
            val_errors,
            val_warnings,
            len(raw_list),
        )
        return

    data_status = 'partial' if val_warnings else 'ok'
    payload['data_status'] = data_status
    payload['validation_warnings'] = val_warnings

    # 通過驗證後原子寫入所有輸出檔與每日快照
    atomic_write_json('screener_data.json', payload, indent=2)
    status_payload = build_status_payload(
        data_status=data_status,
        is_fallback=False,
        market_date=market_date,
        last_success_at=updated_at_iso,
        checked_at=updated_at_iso,
        stock_count=len(raw_list),
        prev_stock_count=len((prev_payload or {}).get('stocks') or []) if isinstance(prev_payload, dict) else None,
        errors=[],
        warnings=val_warnings,
        market_close=market_close,
        schema_version=SCHEMA_VERSION,
        data_provider=data_provider,
    )
    atomic_write_json('status.json', status_payload, indent=2)
    update_history_picks(raw_list, market_date, market.get('regime', 'half'))
    build_futu_signals(raw_list, market, market_date, updated_at_iso)
    snap_path = save_daily_snapshot(payload)
    shard_count = save_ohlc_shards(ohlc_map)

    n_elig = sum(1 for x in raw_list if x.get('eligible'))
    n_watch = sum(1 for x in raw_list if x.get('watch_rank'))
    print(
        f'\n[完成] 數據源={data_provider} | 交易日={market_date} | 狀態={data_status} | 大市閘={market.get("regime_label")}'
        f'{"+半倉試注" if market.get("probe_active") else ""} | '
        f'20MA廣度={breadth.get("above_20ma_pct")}% | '
        f'股票={len(raw_list)} 隻 | eligible={n_elig} | TOP5={n_watch} | '
        f'快照={snap_path} | OHLC分片={shard_count}'
    )


if __name__ == '__main__':
    main()

