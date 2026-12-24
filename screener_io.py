#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AlphaPulse · 數據驗證、原子寫入、備援狀態與每日快照工具 (純標準庫)

設計目標：
1. 零第三方套件依賴，方便在任何環境直接執行與單元測試。
2. 寫入最新 screener_data.json 前執行嚴格 Schema 驗證（必要欄位、空值/NaN/Inf、
   價格合理性、股票筆數異常驟跌防護）。
3. 防止舊交易日覆寫新數據（market_date 單調遞增防呆）。
4. 原子寫入 (.tmp -> os.replace)，驗證失敗時保留上一份有效數據，並將狀態
   寫入 status.json 供前端顯示黃色警示徽章。
5. 每日保存 data/history/YYYY-MM-DD.json 精簡快照，供日後追蹤 Top 5 回測表現。
6. 按首字母將 120 日 OHLCV 分片儲存至 data/ohlc/<letter>.json，避免主檔膨脹。
"""

from __future__ import annotations

import datetime
import json
import math
import os
import re
from typing import Any

REQUIRED_TOP_LEVEL_KEYS = (
    'schema_version',
    'updated_at',
    'market_date',
    'market',
    'breadth',
    'sector_rotation',
    'stocks',
)

REQUIRED_STOCK_KEYS = (
    'ticker',
    'price',
    'daily_change',
    'sector',
    'acc_dist',
    'support',
    'stop_loss',
    'resistance',
    'rr_ratio',
    'd20',
    'd50',
    'd200',
    'rsi',
    'score',
    'rank',
    'setup_tag',
    'eligible',
)

NUMERIC_STOCK_KEYS = (
    'price',
    'daily_change',
    'support',
    'stop_loss',
    'resistance',
    'rr_ratio',
    'd20',
    'd50',
    'd200',
    'rsi',
    'score',
)

VALID_ACC_DIST = {'A', 'B', 'C', 'D', 'E'}
MIN_ABSOLUTE_STOCK_COUNT = 300
MIN_RETENTION_RATIO = 0.80


def _is_finite_number(val: Any) -> bool:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return False
    return math.isfinite(float(val))


def parse_iso_date(date_str: str | None) -> datetime.date | None:
    if not date_str or not isinstance(date_str, str):
        return None
    try:
        return datetime.date.fromisoformat(date_str[:10])
    except ValueError:
        return None


def is_date_regression(new_market_date: str, prev_market_date: str | None) -> bool:
    """回傳 True 代表新抓到的交易日比既有有效數據更舊，必須拒絕覆寫。"""
    new_d = parse_iso_date(new_market_date)
    prev_d = parse_iso_date(prev_market_date)
    if new_d is None or prev_d is None:
        return False
    return new_d < prev_d


def count_weekdays_between(start_date_str: str, end_date_str: str) -> int:
    """計算兩個交易日字串之間的工作日（不含週末）差值，最小為 0。"""
    start_d = parse_iso_date(start_date_str)
    end_d = parse_iso_date(end_date_str)
    if start_d is None or end_d is None or end_d <= start_d:
        return 0
    days = 0
    cur = start_d + datetime.timedelta(days=1)
    while cur <= end_d:
        if cur.weekday() < 5:
            days += 1
        cur += datetime.timedelta(days=1)
    return days


def compute_us_market_close_status(now_utc: datetime.datetime | None = None) -> dict[str, str]:
    """
    依美東時間（含自動夏令 EDT / 冬令 EST 判斷，零外部依賴）回傳收市狀態。
    """
    if now_utc is None:
        now_utc = datetime.datetime.now(datetime.timezone.utc)
    elif now_utc.tzinfo is None:
        now_utc = now_utc.replace(tzinfo=datetime.timezone.utc)
    else:
        now_utc = now_utc.astimezone(datetime.timezone.utc)

    # 計算美東夏令時間起訖（3 月第 2 個星期日 02:00 EST 至 11 月第 1 個星期日 02:00 EDT）
    year = now_utc.year
    march_first = datetime.date(year, 3, 1)
    dst_start_day = 8 + (6 - march_first.weekday()) % 7
    dst_start_utc = datetime.datetime(year, 3, dst_start_day, 7, 0, tzinfo=datetime.timezone.utc)

    nov_first = datetime.date(year, 11, 1)
    dst_end_day = 1 + (6 - nov_first.weekday()) % 7
    dst_end_utc = datetime.datetime(year, 11, dst_end_day, 6, 0, tzinfo=datetime.timezone.utc)

    is_dst = dst_start_utc <= now_utc < dst_end_utc
    et_offset = datetime.timedelta(hours=-4 if is_dst else -5)
    et_tz = datetime.timezone(et_offset, name='EDT' if is_dst else 'EST')
    now_et = now_utc.astimezone(et_tz)
    tz_label = 'EDT' if is_dst else 'EST'

    weekday = now_et.weekday()
    mins = now_et.hour * 60 + now_et.minute

    if weekday >= 5:
        status = 'closed_weekend'
        label = '美東休市（週末）'
    elif mins < 4 * 60:
        status = 'closed_after_hours'
        label = '美東收市（夜盤後）'
    elif mins < 9 * 60 + 30:
        status = 'pre_market'
        label = '美東盤前'
    elif mins < 16 * 60:
        status = 'open'
        label = '美東盤中交易'
    elif mins < 20 * 60:
        status = 'after_hours'
        label = '美東收市（盤後）'
    else:
        status = 'closed'
        label = '美東已收市'

    return {
        'status': status,
        'label': label,
        'et_time': now_et.strftime(f'%Y-%m-%d %H:%M {tz_label}'),
        'tz': tz_label,
    }


def _to_us_eastern(now_utc: datetime.datetime | None = None) -> datetime.datetime:
    if now_utc is None:
        now_utc = datetime.datetime.now(datetime.timezone.utc)
    elif now_utc.tzinfo is None:
        now_utc = now_utc.replace(tzinfo=datetime.timezone.utc)
    else:
        now_utc = now_utc.astimezone(datetime.timezone.utc)

    year = now_utc.year
    march_first = datetime.date(year, 3, 1)
    dst_start_day = 8 + (6 - march_first.weekday()) % 7
    dst_start_utc = datetime.datetime(year, 3, dst_start_day, 7, 0, tzinfo=datetime.timezone.utc)

    nov_first = datetime.date(year, 11, 1)
    dst_end_day = 1 + (6 - nov_first.weekday()) % 7
    dst_end_utc = datetime.datetime(year, 11, dst_end_day, 6, 0, tzinfo=datetime.timezone.utc)

    is_dst = dst_start_utc <= now_utc < dst_end_utc
    et_offset = datetime.timedelta(hours=-4 if is_dst else -5)
    et_tz = datetime.timezone(et_offset, name='EDT' if is_dst else 'EST')
    return now_utc.astimezone(et_tz)


def expected_last_closed_trading_day(now_utc: datetime.datetime | None = None) -> str:
    """
    回傳依美東時間（不含美股國定假期表）預期已收市的最新工作日 (YYYY-MM-DD)。
    例：週三 21:26 EST -> 當日週三；週二 10:15 EST（盤中）-> 週一；週六 -> 週五。
    """
    now_et = _to_us_eastern(now_utc)
    d = now_et.date()
    mins = now_et.hour * 60 + now_et.minute
    # 若為平日且未過收市後 5 分鐘 (16:05 ET)，最近已收市交易日須往前推一日
    if d.weekday() < 5 and mins < 16 * 60 + 5:
        d -= datetime.timedelta(days=1)
    while d.weekday() >= 5:
        d -= datetime.timedelta(days=1)
    return d.isoformat()


INTRADAY_CLOSE_STATUSES = {'open', 'pre_market'}


def should_skip_schedule_run(
    prev_payload: dict[str, Any] | None,
    new_market_date: str,
    cur_market_close_status: str,
    schema_version: str,
) -> bool:
    """
    判斷排程自動更新是否應跳過：
    - 若舊檔為同一個 market_date，但當時係盤中/盤前抓嘅半日快照 (open / pre_market)，
      而家已經收市後，必須「唔跳過」以升級為正式收市價。
    """
    if not isinstance(prev_payload, dict):
        return False
    if prev_payload.get('schema_version') != schema_version:
        return False
    if prev_payload.get('market_date') != new_market_date:
        return False
    prev_mc = prev_payload.get('market_close')
    prev_status = prev_mc.get('status') if isinstance(prev_mc, dict) else None
    if prev_status in INTRADAY_CLOSE_STATUSES and cur_market_close_status not in INTRADAY_CLOSE_STATUSES:
        return False
    return True



def atomic_write_json(path: str, payload: Any, indent: int | None = 2) -> None:
    """以 .tmp + os.replace 原子寫入 JSON，避免寫入途中失敗造成半截壞檔。"""
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp_path = f'{path}.tmp.{os.getpid()}'
    try:
        with open(tmp_path, 'w', encoding='utf-8') as f:
            json.dump(payload, f, ensure_ascii=False, indent=indent, allow_nan=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise


def load_json_safe(path: str) -> Any | None:
    if not os.path.exists(path):
        return None
    try:
        with open(path, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return None


def validate_payload(
    payload: dict[str, Any],
    prev_payload: dict[str, Any] | None = None,
    min_absolute_count: int = MIN_ABSOLUTE_STOCK_COUNT,
    min_retention_ratio: float = MIN_RETENTION_RATIO,
) -> tuple[bool, list[str], list[str]]:
    """
    驗證 screener_data.json 結構與數據合理性。
    回傳 (is_valid, errors, warnings)：
      - errors：致命錯誤（阻擋覆寫，保留上一份有效數據）
      - warnings：非致命警示（可寫入但於 status.json 提示前端）
    """
    errors: list[str] = []
    warnings: list[str] = []

    if not isinstance(payload, dict):
        return False, ['payload 不是有效的 JSON 物件'], warnings

    for key in REQUIRED_TOP_LEVEL_KEYS:
        if key not in payload or payload[key] is None:
            errors.append(f'缺少必要頂層欄位: {key}')

    market_date = payload.get('market_date')
    if parse_iso_date(market_date) is None:
        errors.append(f'market_date 格式無效: {market_date!r}')

    prev_market_date = prev_payload.get('market_date') if isinstance(prev_payload, dict) else None
    if market_date and prev_market_date and is_date_regression(market_date, prev_market_date):
        errors.append(
            f'偵測到交易日倒退：新數據 {market_date} 早於既有有效數據 {prev_market_date}，拒絕覆寫'
        )

    market = payload.get('market')
    if isinstance(market, dict):
        if market.get('price') is not None and not _is_finite_number(market.get('price')):
            errors.append(f'market.price 不是有限數值: {market.get("price")!r}')
        if market.get('error'):
            warnings.append(f'SPY 大市閘抓取異常：{market.get("error")}')
        if not isinstance(market.get('nasdaq'), dict) or market['nasdaq'].get('price') is None:
            warnings.append('未取得 Nasdaq 指數當日數據')
        if not isinstance(market.get('vix'), dict) or market['vix'].get('price') is None:
            warnings.append('未取得 VIX 恐慌指數當日數據')
    else:
        errors.append('market 欄位不是物件')

    stocks = payload.get('stocks')
    if not isinstance(stocks, list):
        errors.append('stocks 欄位不是陣列')
        return False, errors, warnings

    cur_count = len(stocks)
    if cur_count == 0:
        errors.append('stocks 為空陣列')
        return False, errors, warnings

    if cur_count < min_absolute_count:
        errors.append(f'股票筆數過低 ({cur_count} < 門檻 {min_absolute_count})，疑似抓取不完整')

    if isinstance(prev_payload, dict) and isinstance(prev_payload.get('stocks'), list):
        prev_count = len(prev_payload['stocks'])
        if prev_count >= min_absolute_count and cur_count < int(prev_count * min_retention_ratio):
            errors.append(
                f'股票筆數異常驟跌：由 {prev_count} 跌至 {cur_count} '
                f'({cur_count / prev_count * 100:.1f}% < 門檻 {min_retention_ratio * 100:.0f}%)'
            )

    seen_tickers: set[str] = set()
    duplicate_tickers: list[str] = []
    bad_stock_errors = 0

    for idx, stock in enumerate(stocks):
        if not isinstance(stock, dict):
            bad_stock_errors += 1
            if bad_stock_errors <= 5:
                errors.append(f'stocks[{idx}] 不是物件')
            continue

        missing = [k for k in REQUIRED_STOCK_KEYS if k not in stock or stock[k] is None]
        if missing:
            bad_stock_errors += 1
            if bad_stock_errors <= 5:
                errors.append(f'stocks[{idx}] ({stock.get("ticker", "?")}) 缺少必要欄位: {",".join(missing)}')
            continue

        ticker = str(stock['ticker']).strip()
        if not ticker or not re.match(r'^[A-Z0-9.\-^]+$', ticker):
            bad_stock_errors += 1
            if bad_stock_errors <= 5:
                errors.append(f'stocks[{idx}] 無效 ticker: {ticker!r}')
        elif ticker in seen_tickers:
            duplicate_tickers.append(ticker)
        else:
            seen_tickers.add(ticker)

        for nk in NUMERIC_STOCK_KEYS:
            if not _is_finite_number(stock.get(nk)):
                bad_stock_errors += 1
                if bad_stock_errors <= 5:
                    errors.append(f'{ticker}.{nk} 出現 NaN/Inf/非數值: {stock.get(nk)!r}')

        if _is_finite_number(stock.get('price')) and float(stock['price']) <= 0:
            bad_stock_errors += 1
            if bad_stock_errors <= 5:
                errors.append(f'{ticker}.price <= 0: {stock.get("price")!r}')

        if (
            _is_finite_number(stock.get('price'))
            and _is_finite_number(stock.get('stop_loss'))
            and _is_finite_number(stock.get('resistance'))
        ):
            p = float(stock['price'])
            sl = float(stock['stop_loss'])
            res = float(stock['resistance'])
            if sl >= p:
                warnings.append(f'{ticker} 止蝕價 ({sl}) >= 現價 ({p})')
            if res <= p:
                warnings.append(f'{ticker} 阻力價 ({res}) <= 現價 ({p})')

        if stock.get('acc_dist') not in VALID_ACC_DIST:
            bad_stock_errors += 1
            if bad_stock_errors <= 5:
                errors.append(f'{ticker}.acc_dist 無效: {stock.get("acc_dist")!r}')

        if 'sparkline_20' in stock and stock['sparkline_20'] is not None:
            sp = stock['sparkline_20']
            if not isinstance(sp, list) or any(not _is_finite_number(v) for v in sp):
                bad_stock_errors += 1
                if bad_stock_errors <= 5:
                    errors.append(f'{ticker}.sparkline_20 含無效數值')

    if duplicate_tickers:
        errors.append(f'發現重複 ticker: {",".join(duplicate_tickers[:10])}')

    if bad_stock_errors > 5:
        errors.append(f'其餘另有 {bad_stock_errors - 5} 項個股驗證錯誤')

    # 檢查 TOP 5 是否混入 filter_status == '不宜' / '規避'
    top5 = [s for s in stocks if isinstance(s, dict) and s.get('watch_rank') is not None]
    for s in top5:
        if s.get('filter_status') in ('不宜', '規避'):
            warnings.append(
                f'TOP 5 推薦 {s.get("ticker")} 的 filter_status 為 {s.get("filter_status")}'
            )

    return len(errors) == 0, errors, warnings


def build_status_payload(
    *,
    data_status: str,
    is_fallback: bool,
    market_date: str,
    last_success_at: str,
    checked_at: str,
    stock_count: int,
    prev_stock_count: int | None = None,
    errors: list[str] | None = None,
    warnings: list[str] | None = None,
    market_close: dict[str, str] | None = None,
    schema_version: str = '2.1',
    data_provider: str | None = None,
) -> dict[str, Any]:
    """建立 status.json 內容，讓前端統一讀取更新狀態與黃色備援提示。"""
    payload: dict[str, Any] = {
        'schema_version': schema_version,
        'data_status': data_status,  # 'ok' | 'partial' | 'fallback'
        'is_fallback': bool(is_fallback),
        'market_date': market_date,
        'last_success_at': last_success_at,
        'checked_at': checked_at,
        'stock_count': stock_count,
        'prev_stock_count': prev_stock_count,
        'market_close': market_close or compute_us_market_close_status(),
        'errors': list(errors or []),
        'warnings': list(warnings or []),
    }
    if data_provider:
        payload['data_provider'] = data_provider
    return payload


def save_daily_snapshot(
    payload: dict[str, Any],
    history_dir: str = os.path.join('data', 'history'),
    max_days: int = 180,
) -> str | None:
    """
    將當日精簡快照儲存為 data/history/YYYY-MM-DD.json，方便日後回測 Top 5 每日推薦表現。
    """
    market_date = payload.get('market_date')
    if parse_iso_date(market_date) is None:
        return None

    os.makedirs(history_dir, exist_ok=True)
    stocks = payload.get('stocks') or []
    top5 = sorted(
        [s for s in stocks if s.get('watch_rank') is not None],
        key=lambda x: x['watch_rank'],
    )
    market = payload.get('market') or {}
    regime = market.get('regime', 'half')

    snapshot = {
        'schema_version': payload.get('schema_version', '2.1'),
        'market_date': market_date,
        'updated_at': payload.get('updated_at'),
        'updated_at_iso': payload.get('updated_at_iso'),
        'market': market,
        'breadth': payload.get('breadth') or {},
        'sector_rotation': payload.get('sector_rotation') or [],
        'gics_sector_rotation': payload.get('gics_sector_rotation') or [],
        'stock_count': len(stocks),
        'top5_signals': [
            {
                'watch_rank': s.get('watch_rank'),
                'ticker': s.get('ticker'),
                'futu_code': 'US.' + str(s.get('ticker', '')).replace('-', '.'),
                'name': s.get('name'),
                'direction': 'LONG',
                'entry_low': s.get('support'),
                'entry_high': s.get('price'),
                'price': s.get('price'),
                'daily_change': s.get('daily_change'),
                'support': s.get('support'),
                'resistance': s.get('resistance'),
                'stop_loss': s.get('stop_loss'),
                'stop_limit_price': s.get('stop_limit_price'),
                'trailing_stop_pct': s.get('trailing_stop_pct'),
                'rr_ratio': s.get('rr_ratio'),
                'score': s.get('score'),
                'rank': s.get('rank'),
                'acc_dist': s.get('acc_dist'),
                'setup_tag': s.get('setup_tag'),
                'sector': s.get('sector'),
                'gics_sector': s.get('gics_sector'),
                'event': s.get('event'),
                'days_to_earnings': s.get('days_to_earnings'),
                'market_regime': regime,
                'allow_new_entries': regime in ('open', 'half'),
            }
            for s in top5
        ],
        'top20_rank': [
            {
                'rank': s.get('rank'),
                'ticker': s.get('ticker'),
                'price': s.get('price'),
                'daily_change': s.get('daily_change'),
                'score': s.get('score'),
                'acc_dist': s.get('acc_dist'),
                'rr_ratio': s.get('rr_ratio'),
                'sector': s.get('sector'),
                'setup_tag': s.get('setup_tag'),
            }
            for s in stocks[:20]
        ],
    }

    out_path = os.path.join(history_dir, f'{market_date}.json')
    atomic_write_json(out_path, snapshot, indent=2)

    # 僅保留最近 max_days 個交易日快照
    try:
        files = sorted(
            f for f in os.listdir(history_dir)
            if re.match(r'^\d{4}-\d{2}-\d{2}\.json$', f)
        )
        if len(files) > max_days:
            for old_file in files[:-max_days]:
                os.remove(os.path.join(history_dir, old_file))
    except OSError:
        pass

    return out_path


def save_ohlc_shards(
    ohlc_map: dict[str, list[list[Any]]],
    ohlc_dir: str = os.path.join('data', 'ohlc'),
) -> int:
    """
    將 {ticker: [[date, open, high, low, close, volume], ...]} 按首字母分片寫入
    data/ohlc/<letter>.json，讓前端抽屜按需懶載入 K 線。
    """
    if not ohlc_map:
        return 0
    os.makedirs(ohlc_dir, exist_ok=True)
    buckets: dict[str, dict[str, list[list[Any]]]] = {}
    for ticker, bars in ohlc_map.items():
        if not bars:
            continue
        first = ticker[0].upper()
        key = first if 'A' <= first <= 'Z' else 'OTHER'
        buckets.setdefault(key, {})[ticker] = bars

    written = 0
    for key, data in buckets.items():
        path = os.path.join(ohlc_dir, f'{key}.json')
        atomic_write_json(path, data, indent=None)
        written += 1
    return written


def repair_history_picks_days_held(history_path: str = 'history_picks.json') -> bool:
    """
    修復既有 history_picks.json 內因舊日期回退覆寫所導致的 days_held 亂跳問題。
    保留所有原始推薦股與價位，只重算合理的交易日持有天數並更新 summary。
    """
    data = load_json_safe(history_path)
    if not isinstance(data, dict) or not isinstance(data.get('records'), list):
        return False

    ref_date = data.get('updated_at')
    if parse_iso_date(ref_date) is None and data['records']:
        ref_date = max(
            (r.get('market_date', '') for r in data['records']),
            default='',
        )
    if parse_iso_date(ref_date) is None:
        return False

    changed = False
    for rec in data['records']:
        mdate = rec.get('market_date')
        if not mdate:
            continue
        true_days = count_weekdays_between(mdate, ref_date)
        if rec.get('last_tracked_date') != ref_date:
            rec['last_tracked_date'] = ref_date
            changed = True
        for p in rec.get('picks', []):
            if p.get('days_held') != true_days:
                p['days_held'] = true_days
                changed = True
            if true_days < 5 and p.get('return_5d') is not None:
                p['return_5d'] = None
                changed = True
            if true_days < 10 and p.get('return_10d') is not None:
                p['return_10d'] = None
                changed = True

    if not changed:
        return False

    all_picks = [p for r in data['records'] for p in r.get('picks', [])]
    eval_picks = [p for p in all_picks if int(p.get('days_held', 0)) >= 1]
    picks_5d = [p for p in all_picks if p.get('return_5d') is not None]
    picks_10d = [p for p in all_picks if p.get('return_10d') is not None]

    def _stats(items: list[dict[str, Any]], key: str) -> tuple[float | None, float | None]:
        if not items:
            return None, None
        wins = sum(1 for i in items if float(i[key]) > 0)
        avg = sum(float(i[key]) for i in items) / len(items)
        return round(wins / len(items) * 100, 1), round(avg, 2)

    wr_all, avg_all = _stats(eval_picks, 'return_pct')
    wr_5d, avg_5d = _stats(picks_5d, 'return_5d')
    wr_10d, avg_10d = _stats(picks_10d, 'return_10d')

    summary = data.get('summary') or {}
    summary.update({
        'total_days': len(data['records']),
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
    })
    data['summary'] = summary
    atomic_write_json(history_path, data, indent=2)
    return True
