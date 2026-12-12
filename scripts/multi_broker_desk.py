import datetime
import json
import os
import traceback
import numpy as np
import pandas as pd
import requests
import websocket

TG_BOT_TOKEN = os.environ["TG_BOT_TOKEN"]
DEFAULT_CHAT_ID = os.environ["DEFAULT_CHAT_ID"]

DERIV_WS_URLS = [
    "wss://api-core.deriv.com/options/v1/ws/public",
    "wss://api.derivws.com/trading/v1/options/ws/public",
]

PILLARS = {
    "SYNTHETICS": ["R_10", "R_25", "R_50", "R_75", "R_100", "1HZ10V", "1HZ25V", "1HZ50V", "1HZ75V", "1HZ100V", "JD50", "JD75", "stpRNG"],
    "CRASH_BOOM": ["BOOM300N", "BOOM500", "BOOM1000", "CRASH300N", "CRASH500", "CRASH1000"],
    "CRYPTO": ["cryBTCUSD", "cryETHUSD"],
    "FOREX": ["frxEURUSD", "frxGBPUSD", "frxUSDJPY", "frxAUDUSD", "frxUSDCAD", "frxUSDCHF", "frxNZDUSD", "frxEURJPY", "frxGBPJPY"],
    "COMMODITIES": ["frxXAUUSD", "frxXAGUSD", "frxXPTUSD", "frxXPDUSD"],
    "INDICES": ["OTC_SPC", "OTC_NDX", "OTC_DJI", "OTC_FTSE", "OTC_GDAXI", "OTC_N225"],
}


def is_weekday_markets_open() -> bool:
    now = datetime.datetime.now(datetime.timezone.utc)
    wd = now.weekday()
    if wd == 5:
        return False
    if wd == 4 and now.hour >= 21:
        return False
    if wd == 6 and now.hour < 21:
        return False
    return True


def send_tg(chat_id: str, text: str):
    requests.post(
        f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendMessage",
        json={"chat_id": chat_id, "text": text[:3950]},
        timeout=15,
    )


def fetch_deriv_candles_batch(symbols: list[str], granularity: int = 3600, count: int = 250) -> dict[str, pd.DataFrame]:
    last_err = None
    for url in DERIV_WS_URLS:
        ws = None
        try:
            ws = websocket.create_connection(url, timeout=15)
            out = {}
            for idx, sym in enumerate(symbols, start=1):
                req = {
                    "ticks_history": sym,
                    "adjust_start_time": 1,
                    "count": count,
                    "end": "latest",
                    "granularity": granularity,
                    "style": "candles",
                    "req_id": idx,
                }
                ws.send(json.dumps(req))
                raw = json.loads(ws.recv())
                candles = raw.get("candles") or []
                if len(candles) >= 200:
                    out[sym] = pd.DataFrame(candles)[["epoch", "open", "high", "low", "close"]]
            ws.close()
            if out:
                return out
        except Exception as exc:
            last_err = exc
            if ws:
                try:
                    ws.close()
                except Exception:
                    pass
    raise RuntimeError(f"Deriv public feed unavailable from runner: {last_err}")


def compute_indicators(df: pd.DataFrame, params: dict) -> dict:
    close = df["close"].astype(float)
    high = df["high"].astype(float)
    low = df["low"].astype(float)

    ema_fast_series = close.ewm(span=int(params.get("ema_fast", 50)), adjust=False).mean()
    ema_slow_series = close.ewm(span=int(params.get("ema_slow", 200)), adjust=False).mean()

    delta = close.diff()
    gain = delta.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
    loss = (-delta.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
    rsi = (100 - (100 / (1 + (gain / loss.replace(0, np.nan))))).iloc[-1]

    tr = pd.concat([high - low, (high - close.shift()).abs(), (low - close.shift()).abs()], axis=1).max(axis=1)
    atr = tr.ewm(alpha=1 / 14, adjust=False).mean().iloc[-1]

    up = high.diff()
    dn = -low.diff()
    pdm = np.where((up > dn) & (up > 0), up, 0.0)
    mdm = np.where((dn > up) & (dn > 0), dn, 0.0)
    sm_tr = tr.ewm(alpha=1 / 14, adjust=False).mean()
    pdi = 100 * (pd.Series(pdm, index=df.index).ewm(alpha=1 / 14, adjust=False).mean() / sm_tr)
    mdi = 100 * (pd.Series(mdm, index=df.index).ewm(alpha=1 / 14, adjust=False).mean() / sm_tr)
    dx = 100 * (pdi - mdi).abs() / (pdi + mdi).replace(0, np.nan)
    adx = dx.ewm(alpha=1 / 14, adjust=False).mean().iloc[-1]

    return {
        "last_close": round(float(close.iloc[-1]), 5),
        "ema_fast": round(float(ema_fast_series.iloc[-1]), 5),
        "ema_fast_prev5": round(float(ema_fast_series.iloc[-6]), 5),
        "ema_slow": round(float(ema_slow_series.iloc[-1]), 5),
        "rsi14": round(float(rsi), 2),
        "atr14": round(float(atr), 5),
        "adx14": round(float(adx), 2),
    }


def run_deriv_regime_audit(chat_id: str, params: dict):
    weekday_open = is_weekday_markets_open()
    active_pillars = ["SYNTHETICS", "CRASH_BOOM", "CRYPTO"] + (
        ["FOREX", "COMMODITIES", "INDICES"] if weekday_open else []
    )
    all_syms = [s for p in active_pillars for s in PILLARS[p]]

    candles_map = fetch_deriv_candles_batch(all_syms, granularity=3600, count=250)
    lines = [f"DERIV 6-PILLAR REGIME AUDIT ({len(candles_map)} markets | Mode: {'WEEKDAY FULL' if weekday_open else 'WEEKEND 24/7'}):"]

    for pillar in active_pillars:
        pillar_rows = []
        for sym in PILLARS[pillar]:
            df = candles_map.get(sym)
            if df is None:
                continue
            ind = compute_indicators(df, params)
            trend = "UP" if ind["ema_fast"] >= ind["ema_slow"] else "DN"
            engine = "MULT" if ind["adx14"] >= 25 else "OPT"
            pillar_rows.append((ind["adx14"], f"• {sym}: {trend} | RSI {ind['rsi14']} | ADX {ind['adx14']} [{engine}]"))

        pillar_rows.sort(key=lambda x: x[0], reverse=True)
        if pillar_rows:
            lines.append(f"\n[{pillar}]")
            lines.extend(row[1] for row in pillar_rows[:3])

    send_tg(chat_id, "\n".join(lines))


def main():
    mode = os.environ.get("MODE", "audit_regime")
    payload = json.loads(os.environ.get("PAYLOAD_JSON", "{}"))
    chat_id = str(payload.get("chatId") or DEFAULT_CHAT_ID)
    params = payload.get("params", {})

    try:
        if mode in ("audit_regime", "scan_now"):
            run_deriv_regime_audit(chat_id, params)
        else:
            send_tg(chat_id, f"Deriv desk mode [{mode}] is handled directly on Cloudflare Edge.")
    except Exception as exc:
        send_tg(chat_id, f"DERIV AUDIT ERROR:\n{exc}\n\n{traceback.format_exc()[-500:]}")
        raise


if __name__ == "__main__":
    main()