#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AlphaPulse · Alpaca Market Data API v2 日線抓取模組 (主數據源)

設計原則：
1. 僅從環境變數讀取金鑰（ALPACA_API_KEY / ALPACA_API_SECRET，亦兼容
   APCA_API_KEY_ID / APCA_API_SECRET_KEY），絕不將任何密鑰寫入程式、日誌或前端。
2. 免費 Basic 方案只要將 end 時間設於至少 16 分鐘前（收市後執行完全符合），
   即可直接查詢全美股 SIP 合併行情日線 (feed='sip', adjustment='all')。
3. 自動處理：
   - 股份類別代號轉換 (BRK-B <-> BRK.B)
   - next_page_token 分頁與安全頁數上限
   - HTTP 429 限速與 5xx 暫時異常自動重試（backoff）
   - 若無權限存取 SIP 則自動降級至 IEX（並記錄於 stats）
4. 回傳標準化 DataFrame（欄位 Open/High/Low/Close/Volume，無時區午夜日期索引），
   與 screener.py 原有計算管線無縫接軌。
"""

from __future__ import annotations

import datetime
import math
import os
import time
from typing import Any, Callable

try:
    import pandas as pd
except ImportError:
    pd = None

try:
    import requests
except ImportError:
    requests = None

ALPACA_BARS_URL = 'https://data.alpaca.markets/v2/stocks/bars'


def get_alpaca_credentials() -> tuple[str, str] | None:
    """從環境變數安全讀取 Alpaca 金鑰；缺少時回傳 None。"""
    key = (os.environ.get('ALPACA_API_KEY') or os.environ.get('APCA_API_KEY_ID') or '').strip()
    secret = (os.environ.get('ALPACA_API_SECRET') or os.environ.get('APCA_API_SECRET_KEY') or '').strip()
    if not key or not secret:
        return None
    return key, secret


def has_alpaca_credentials() -> bool:
    return get_alpaca_credentials() is not None


def to_alpaca_symbol(ticker: str) -> str:
    """BRK-B -> BRK.B"""
    return str(ticker or '').strip().upper().replace('-', '.')


def from_alpaca_symbol(symbol: str) -> str:
    """BRK.B -> BRK-B"""
    return str(symbol or '').strip().upper().replace('.', '-')


def compute_safe_sip_end(now_utc: datetime.datetime | None = None, delay_minutes: int = 16) -> str:
    """
    確保 end 時間至少早於現在 16 分鐘，讓 Alpaca 免費 Basic 方案也能順利取得
    全美股 SIP 合併行情日線而不觸發 403。
    """
    if now_utc is None:
        now_utc = datetime.datetime.now(datetime.timezone.utc)
    elif now_utc.tzinfo is None:
        now_utc = now_utc.replace(tzinfo=datetime.timezone.utc)
    else:
        now_utc = now_utc.astimezone(datetime.timezone.utc)
    safe_end = now_utc - datetime.timedelta(minutes=max(16, int(delay_minutes)))
    return safe_end.strftime('%Y-%m-%dT%H:%M:%SZ')


def build_bars_params(
    symbols: list[str],
    start_date: str,
    end_rfc3339: str,
    feed: str = 'sip',
    page_token: str | None = None,
    limit: int = 10000,
) -> dict[str, Any]:
    params: dict[str, Any] = {
        'symbols': ','.join(symbols),
        'timeframe': '1Day',
        'start': start_date,
        'end': end_rfc3339,
        'adjustment': 'all',
        'feed': feed,
        'limit': limit,
        'sort': 'asc',
    }
    if page_token:
        params['page_token'] = page_token
    return params


def normalize_bar_rows(raw_bars: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """將單隻股票的 Alpaca bar 列表正規化為按日期遞增、數值有效的列清單。"""
    by_date: dict[str, dict[str, Any]] = {}
    for b in raw_bars or []:
        t_raw = str(b.get('t') or '')
        if len(t_raw) < 10:
            continue
        d_str = t_raw[:10]
        c = b.get('c')
        if c is None or isinstance(c, bool):
            continue
        try:
            c_f = float(c)
            if not math.isfinite(c_f) or c_f <= 0:
                continue
            o_f = float(b['o']) if b.get('o') is not None and math.isfinite(float(b['o'])) else c_f
            h_f = float(b['h']) if b.get('h') is not None and math.isfinite(float(b['h'])) else max(o_f, c_f)
            l_f = float(b['l']) if b.get('l') is not None and math.isfinite(float(b['l'])) else min(o_f, c_f)
            v_f = float(b['v']) if b.get('v') is not None and math.isfinite(float(b['v'])) else 0.0
        except (TypeError, ValueError):
            continue
        by_date[d_str] = {
            'Date': d_str,
            'Open': o_f,
            'High': h_f,
            'Low': l_f,
            'Close': c_f,
            'Volume': v_f,
        }
    return [by_date[d] for d in sorted(by_date.keys())]


def _rows_to_df(rows: list[dict[str, Any]]) -> Any:
    df = pd.DataFrame(rows)
    df['Date'] = pd.to_datetime(df['Date'])
    df = df.set_index('Date').sort_index()
    df.index = df.index.normalize()
    return df[['Open', 'High', 'Low', 'Close', 'Volume']]


def fetch_alpaca_daily_dfs(
    tickers: list[str],
    *,
    now_utc: datetime.datetime | None = None,
    lookback_days: int = 385,
    chunk_size: int = 30,
    feed: str = 'sip',
    max_pages_per_chunk: int = 20,
    max_retries: int = 3,
    request_get: Callable[..., Any] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """
    批次向 Alpaca Market Data API 下載歷史日線。
    回傳 (dfs_map, stats)，dfs_map 的 key 與輸入 ticker 格式一致（例如 BRK-B）。
    """
    stats: dict[str, Any] = {
        'provider': 'alpaca',
        'feed': feed,
        'requested': len(tickers),
        'fetched': 0,
        'requests': 0,
        'errors': [],
        'fallback_to_iex': False,
    }
    creds = get_alpaca_credentials()
    if creds is None:
        stats['errors'].append('未設定 ALPACA_API_KEY / ALPACA_API_SECRET 環境變數')
        return {}, stats
    if pd is None or (request_get is None and requests is None):
        stats['errors'].append('缺少 pandas 或 requests 套件')
        return {}, stats

    api_key, api_secret = creds
    http_get = request_get or requests.get
    headers = {
        'APCA-API-KEY-ID': api_key,
        'APCA-API-SECRET-KEY': api_secret,
        'Accept': 'application/json',
    }

    if now_utc is None:
        now_utc = datetime.datetime.now(datetime.timezone.utc)
    elif now_utc.tzinfo is None:
        now_utc = now_utc.replace(tzinfo=datetime.timezone.utc)
    else:
        now_utc = now_utc.astimezone(datetime.timezone.utc)

    start_date = (now_utc.date() - datetime.timedelta(days=lookback_days)).isoformat()
    end_rfc3339 = compute_safe_sip_end(now_utc, delay_minutes=16)

    # 去重並保留原 ticker 對照表
    unique_tickers: list[str] = list(dict.fromkeys(tickers))
    sym_to_orig = {to_alpaca_symbol(t): t for t in unique_tickers}
    alpaca_symbols = list(sym_to_orig.keys())

    active_feed = feed
    raw_by_ticker: dict[str, list[dict[str, Any]]] = {}
    auth_failed = False

    print(
        f'正在透過 Alpaca ({active_feed.upper()}, adjustment=all) 批次下載 '
        f'{len(alpaca_symbols)} 隻股票日線（{start_date} ~ {end_rfc3339}）...'
    )

    for i in range(0, len(alpaca_symbols), chunk_size):
        if auth_failed:
            break
        chunk = alpaca_symbols[i : i + chunk_size]
        page_token: str | None = None
        for _page in range(max_pages_per_chunk):
            params = build_bars_params(
                chunk,
                start_date,
                end_rfc3339,
                feed=active_feed,
                page_token=page_token,
            )
            resp = None
            for attempt in range(max_retries):
                try:
                    stats['requests'] += 1
                    resp = http_get(ALPACA_BARS_URL, headers=headers, params=params, timeout=30)
                except Exception as exc:
                    if attempt == max_retries - 1:
                        stats['errors'].append(f'批次 {i // chunk_size + 1} 連線失敗: {type(exc).__name__}')
                        resp = None
                    else:
                        time.sleep(1.5 * (attempt + 1))
                    continue

                if resp.status_code == 200:
                    break
                if resp.status_code == 429:
                    time.sleep(2.5 * (attempt + 1))
                    continue
                if resp.status_code == 403 and active_feed == 'sip':
                    print('  Alpaca SIP 查詢回傳 403，自動降級為 IEX feed 重試...')
                    active_feed = 'iex'
                    stats['feed'] = 'iex'
                    stats['fallback_to_iex'] = True
                    params['feed'] = 'iex'
                    continue
                if resp.status_code == 401:
                    stats['errors'].append('Alpaca API 金鑰驗證失敗 (HTTP 401)')
                    auth_failed = True
                    break
                if 500 <= resp.status_code < 600 and attempt < max_retries - 1:
                    time.sleep(1.5 * (attempt + 1))
                    continue

                stats['errors'].append(f'批次 {i // chunk_size + 1} HTTP {resp.status_code}')
                break

            if auth_failed or resp is None or resp.status_code != 200:
                break

            try:
                body = resp.json()
            except Exception:
                stats['errors'].append(f'批次 {i // chunk_size + 1} JSON 解析失敗')
                break

            bars_dict = body.get('bars') or {}
            if isinstance(bars_dict, dict):
                for asym, bars in bars_dict.items():
                    orig = sym_to_orig.get(asym, from_alpaca_symbol(asym))
                    if bars:
                        raw_by_ticker.setdefault(orig, []).extend(bars)

            page_token = body.get('next_page_token')
            if not page_token:
                break

    dfs: dict[str, Any] = {}
    for orig, bars in raw_by_ticker.items():
        rows = normalize_bar_rows(bars)
        if len(rows) >= 20:
            dfs[orig] = _rows_to_df(rows)

    stats['fetched'] = len(dfs)
    print(
        f'Alpaca ({active_feed.upper()}) 完成：成功 {len(dfs)} / {len(unique_tickers)} 隻'
        f'（共 {stats["requests"]} 次請求）'
    )
    return dfs, stats
