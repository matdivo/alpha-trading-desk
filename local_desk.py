import asyncio
import json
import math
import os
import re
import sys
import time
from datetime import datetime, timezone
import requests
import websockets

ASSET_GROUPS = {
    "SYNTHETICS": ["R_75", "1HZ75V", "JD50"],
    "CRASH_BOOM": ["BOOM500", "CRASH500", "BOOM1000"],
    "CRYPTO": ["cryBTCUSD", "cryETHUSD", "crySOLUSD"],
    "FOREX": ["frxEURUSD", "frxGBPUSD", "frxUSDJPY"],
    "COMMODITIES": ["frxXAUUSD", "frxXAGUSD", "frxXPTUSD"],
}

SCALP_5M_SYMBOLS = ["R_75", "1HZ75V", "JD50", "frxXAUUSD", "frxXAGUSD", "frxXPTUSD"]

CONFIG = {
    "risk_pct": 1.25,
    "min_rr": 2.6,
    "min_confidence": 76,
    "rsi_long_max": 42,
    "rsi_short_min": 58,
    "min_adx": 22,
    "cooldown_sec": 7200,
    "max_trades_per_scan": 3,
    "early_cut_loss_pct": 60,
    "breakeven_lock_rr": 1.0,
    "profit_harvest_rr": 1.8,
}

STATE_FILE = "desk_state.json"


def load_env_file(path=".env"):
    if not os.path.exists(path):
        return
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


load_env_file()

DERIV_TOKEN = os.getenv("DERIV_TOKEN", "").strip()
DERIV_APP_ID = os.getenv("DERIV_APP_ID", "1089").strip() or "1089"
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
TG_BOT_TOKEN = os.getenv("TG_BOT_TOKEN", "").strip()
TG_CHAT_ID = os.getenv("TG_CHAT_ID", "").strip()


def load_state():
    if os.path.exists(STATE_FILE):
        try:
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                return {"cooldowns": data.get("cooldowns", {}), "peaks": data.get("peaks", {})}
        except Exception:
            pass
    return {"cooldowns": {}, "peaks": {}}


def save_state(state):
    now = int(time.time())
    state["cooldowns"] = {k: v for k, v in state["cooldowns"].items() if now - int(v) < 86400}
    with open(STATE_FILE, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)


def send_telegram(text):
    print(text)
    if not TG_BOT_TOKEN or not TG_CHAT_ID:
        return
    url = f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendMessage"
    for i in range(0, len(text), 3900):
        try:
            requests.post(url, json={"chat_id": TG_CHAT_ID, "text": text[i : i + 3900]}, timeout=10)
        except Exception as e:
            print(f"[Telegram warning]: {e}")


def get_pillar(sym):
    s = sym.upper()
    if s.startswith(("BOOM", "CRASH")):
        return "CRASH_BOOM"
    if s.startswith("CRY"):
        return "CRYPTO"
    if s.startswith(("FRXXAU", "FRXXAG", "FRXXPT")):
        return "COMMODITIES"
    if s.startswith("FRX"):
        return "FOREX"
    return "SYNTHETICS"


def get_active_symbols():
    now = datetime.now(timezone.utc)
    day = now.weekday()  # Mon=0 .. Sun=6
    hour = now.hour
    weekday_open = not (day == 5 or (day == 6 and hour < 21) or (day == 4 and hour >= 21))
    groups = ["SYNTHETICS", "CRASH_BOOM", "CRYPTO"]
    if weekday_open:
        groups.extend(["FOREX", "COMMODITIES"])
    return [sym for g in groups for sym in ASSET_GROUPS[g]]


def calc_ema(vals, period):
    k = 2.0 / (period + 1)
    out = [vals[0]]
    for x in vals[1:]:
        out.append(x * k + out[-1] * (1.0 - k))
    return out


def calc_indicators(candles):
    opens = [float(c.get("open", c["close"])) for c in candles]
    closes = [float(c["close"]) for c in candles]
    highs = [float(c["high"]) for c in candles]
    lows = [float(c["low"]) for c in candles]
    n = len(closes)

    ema50 = calc_ema(closes, 50)
    ema200 = calc_ema(closes, 200)

    # RSI 14
    gains, losses = [], []
    for i in range(1, n):
        d = closes[i] - closes[i - 1]
        gains.append(max(d, 0.0))
        losses.append(max(-d, 0.0))
    avg_g = sum(gains[:14]) / 14.0
    avg_l = sum(losses[:14]) / 14.0
    for i in range(14, len(gains)):
        avg_g = (avg_g * 13 + gains[i]) / 14.0
        avg_l = (avg_l * 13 + losses[i]) / 14.0
    rsi14 = 100.0 if avg_l == 0 else 100.0 - (100.0 / (1.0 + avg_g / avg_l))

    # RSI 7
    g7 = sum(gains[-20:-13]) / 7.0
    l7 = sum(losses[-20:-13]) / 7.0
    for i in range(len(gains) - 13, len(gains)):
        g7 = (g7 * 6 + gains[i]) / 7.0
        l7 = (l7 * 6 + losses[i]) / 7.0
    rsi7 = 100.0 if l7 == 0 else 100.0 - (100.0 / (1.0 + g7 / l7))

    # ATR 14 & ADX 14
    trs, pdms, mdms = [], [], []
    for i in range(1, n):
        hd = highs[i] - highs[i - 1]
        ld = lows[i - 1] - lows[i]
        pdms.append(hd if hd > ld and hd > 0 else 0.0)
        mdms.append(ld if ld > hd and ld > 0 else 0.0)
        trs.append(max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1])))

    atr = sum(trs[:14]) / 14.0
    sp = sum(pdms[:14]) / 14.0
    sm = sum(mdms[:14]) / 14.0
    dxs = []
    for i in range(14, len(trs)):
        atr = (atr * 13 + trs[i]) / 14.0
        sp = (sp * 13 + pdms[i]) / 14.0
        sm = (sm * 13 + mdms[i]) / 14.0
        pdi = (sp / atr) * 100.0 if atr > 0 else 0.0
        mdi = (sm / atr) * 100.0 if atr > 0 else 0.0
        dxs.append((abs(pdi - mdi) / (pdi + mdi)) * 100.0 if (pdi + mdi) > 0 else 0.0)

    adx14 = sum(dxs[:14]) / max(1, min(14, len(dxs)))
    for i in range(14, len(dxs)):
        adx14 = (adx14 * 13 + dxs[i]) / 14.0

    sl20 = closes[-20:]
    mean20 = sum(sl20) / 20.0
    std20 = math.sqrt(sum((x - mean20) ** 2 for x in sl20) / 20.0)

    return {
        "last_close": round(closes[-1], 5),
        "prev_close": round(closes[-2], 5),
        "bar_open": round(opens[-1], 5),
        "bar_high": round(highs[-1], 5),
        "bar_low": round(lows[-1], 5),
        "bar_range": round(highs[-1] - lows[-1], 5),
        "ema50": round(ema50[-1], 5),
        "ema200": round(ema200[-1], 5),
        "rsi14": round(rsi14, 2),
        "rsi7": round(rsi7, 2),
        "atr14": round(atr, 5),
        "adx14": round(adx14, 2),
        "bb_upper": round(mean20 + 2.0 * std20, 5),
        "bb_lower": round(mean20 - 2.0 * std20, 5),
        "bb_upper22": round(mean20 + 2.2 * std20, 5),
        "bb_lower22": round(mean20 - 2.2 * std20, 5),
        "donchian_high": round(max(highs[-21:-1]), 5),
        "donchian_low": round(min(lows[-21:-1]), 5),
    }


def audit_with_gemini(setup):
    if not GEMINI_API_KEY:
        raise RuntimeError("GEMINI_API_KEY is missing in .env")
    url = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={GEMINI_API_KEY}"
    prompt = (
        f"You are an institutional risk auditor for Deriv. Evaluate this {setup['timeframe']} "
        f"{setup['strategy']} ({setup['direction']}) setup on {setup['symbol']}. "
        f"Minimum confidence: {CONFIG['min_confidence']}. "
        f'Return ONLY JSON: {{"approved":boolean,"confidence":number,"reasoning":string}}\n'
        f"Data: {json.dumps(setup)}"
    )
    resp = requests.post(
        url,
        json={
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": {"temperature": 0.15, "responseMimeType": "application/json"},
        },
        timeout=20,
    )
    data = resp.json()
    if not resp.ok:
        raise RuntimeError(f"Gemini error ({resp.status_code}): {data}")
    raw = data["candidates"][0]["content"]["parts"][0]["text"]
    return json.loads(raw)


async def deriv_rpc(ws, payload, req_id):
    msg = dict(payload)
    msg["req_id"] = req_id
    await ws.send(json.dumps(msg))
    while True:
        raw = await asyncio.wait_for(ws.recv(), timeout=12)
        data = json.loads(raw)
        if data.get("req_id") == req_id:
            if "error" in data:
                raise RuntimeError(data["error"].get("message", "Deriv API error"))
            return data


async def run_once(test_only=False):
    if not DERIV_TOKEN:
        raise RuntimeError("DERIV_TOKEN is missing in .env")

    state = load_state()
    symbols = get_active_symbols()
    ws_url = f"wss://ws.derivws.com/websockets/v3?app_id={DERIV_APP_ID}"
    seq = 1

    async with websockets.connect(ws_url, ping_interval=20) as ws:
        auth = await deriv_rpc(ws, {"authorize": DERIV_TOKEN}, seq)
        seq += 1
        loginid = auth.get("authorize", {}).get("loginid", "Deriv")

        bal_res = await deriv_rpc(ws, {"balance": 1}, seq)
        seq += 1
        equity = float(bal_res.get("balance", {}).get("balance", 0.0))

        # 1. Manage open Multiplier positions
        port_res = await deriv_rpc(ws, {"portfolio": 1}, seq)
        seq += 1
        contracts = port_res.get("portfolio", {}).get("contracts", [])
        active_ids = {str(c["contract_id"]) for c in contracts}
        state["peaks"] = {k: v for k, v in state["peaks"].items() if k in active_ids}

        prot_logs = []
        for c in contracts:
            if not str(c.get("contract_type", "")).startswith("MULT"):
                continue
            cid = int(c["contract_id"])
            poc_res = await deriv_rpc(ws, {"proposal_open_contract": 1, "contract_id": cid}, seq)
            seq += 1
            poc = poc_res.get("proposal_open_contract", {})
            if not poc or poc.get("is_sold"):
                continue
            buy = float(poc.get("buy_price", 0))
            pnl = float(poc.get("profit", 0))
            sl = float(poc.get("limit_order", {}).get("stop_loss", {}).get("order_amount", buy * 0.5))
            peak = max(float(state["peaks"].get(str(cid), 0)), pnl)
            if pnl > float(state["peaks"].get(str(cid), 0)):
                state["peaks"][str(cid)] = pnl

            if sl > 0 and pnl >= sl * CONFIG["profit_harvest_rr"]:
                await deriv_rpc(ws, {"sell": cid, "price": 0}, seq)
                seq += 1
                state["peaks"].pop(str(cid), None)
                prot_logs.append(f"PROFIT HARVESTED: #{cid} {poc.get('underlying')} at +${pnl:.2f}")
            elif sl > 0 and peak >= sl * CONFIG["breakeven_lock_rr"] and pnl <= sl * 0.15:
                await deriv_rpc(ws, {"sell": cid, "price": 0}, seq)
                seq += 1
                state["peaks"].pop(str(cid), None)
                prot_logs.append(f"BREAKEVEN RATCHET: #{cid} {poc.get('underlying')} at +${pnl:.2f}")
            elif buy > 0 and pnl < 0 and (abs(pnl) / buy) * 100 >= CONFIG["early_cut_loss_pct"]:
                await deriv_rpc(ws, {"sell": cid, "price": 0}, seq)
                seq += 1
                state["peaks"].pop(str(cid), None)
                prot_logs.append(f"LOSS CUT: #{cid} {poc.get('underlying')} at -${abs(pnl):.2f}")

        if prot_logs:
            send_telegram(f"POSITION PROTECTION ({loginid}):\n" + "\n".join(prot_logs))

        # 2. Scan 3-per-group universe
        targets = []
        for sym in symbols:
            targets.append((sym, "1H", 3600))
            targets.append((sym, "15M", 900))
            if sym in SCALP_5M_SYMBOLS:
                targets.append((sym, "5M", 300))

        computed = []
        h1_map = {}
        for sym, tf, gran in targets:
            try:
                hist = await deriv_rpc(
                    ws,
                    {
                        "ticks_history": sym,
                        "adjust_start_time": 1,
                        "count": 220,
                        "end": "latest",
                        "granularity": gran,
                        "style": "candles",
                    },
                    seq,
                )
                seq += 1
                await asyncio.sleep(0.08)
                candles = hist.get("candles", [])
                if len(candles) < 60:
                    continue
                ind = calc_indicators(candles)
                computed.append({"sym": sym, "tf": tf, "pillar": get_pillar(sym), "ind": ind})
                if tf == "1H":
                    h1_map[sym] = ind
            except Exception:
                seq += 1

        if test_only:
            lines = [
                f"DELL PC DESK CONNECTED ({loginid})",
                f"Balance: ${equity:.2f} | Open Trades: {len(contracts)} | Feeds: {len(computed)}/{len(targets)}",
            ]
            for p in ["SYNTHETICS", "CRASH_BOOM", "CRYPTO", "FOREX", "COMMODITIES"]:
                grp = [x for x in computed if x["pillar"] == p and x["tf"] == "1H"]
                if not grp:
                    continue
                lines.append(f"\n[{p}]")
                for x in grp:
                    side = "UP" if x["ind"]["ema50"] >= x["ind"]["ema200"] else "DN"
                    lines.append(f"• {x['sym']}: {side} | RSI {x['ind']['rsi14']} | ADX {x['ind']['adx14']}")
            send_telegram("\n".join(lines))
            save_state(state)
            return

        # 3. Evaluate Setups
        now = int(time.time())
        candidates = []
        for item in computed:
            sym, tf, pillar, ind = item["sym"], item["tf"], item["pillar"], item["ind"]
            cd_key = f"{sym}_{tf}"
            if now - int(state["cooldowns"].get(cd_key, 0)) < CONFIG["cooldown_sec"]:
                continue

            h1 = h1_map.get(sym)
            h1_bull = bool(h1 and h1["last_close"] > h1["ema200"] and h1["ema50"] >= h1["ema200"])
            h1_bear = bool(h1 and h1["last_close"] < h1["ema200"] and h1["ema50"] <= h1["ema200"])
            h1_trend = "BULLISH" if h1_bull else ("BEARISH" if h1_bear else "NEUTRAL")

            if tf == "5M":
                if ind["bar_low"] <= ind["bb_lower22"] and ind["rsi7"] <= 22 and ind["last_close"] > ind["bar_open"] and not h1_bear:
                    candidates.append({**ind, "symbol": sym, "pillar": pillar, "timeframe": tf, "strategy": "SCALP", "direction": "LONG", "h1_trend": h1_trend, "score": 100 - ind["rsi7"]})
                    continue
                if ind["bar_high"] >= ind["bb_upper22"] and ind["rsi7"] >= 78 and ind["last_close"] < ind["bar_open"] and not h1_bull:
                    candidates.append({**ind, "symbol": sym, "pillar": pillar, "timeframe": tf, "strategy": "SCALP", "direction": "SHORT", "h1_trend": h1_trend, "score": ind["rsi7"]})
                    continue

            if ind["last_close"] > ind["ema200"] and ind["ema50"] >= ind["ema200"] and ind["adx14"] >= CONFIG["min_adx"] and ind["rsi14"] <= CONFIG["rsi_long_max"] and (tf == "1H" or h1_bull):
                candidates.append({**ind, "symbol": sym, "pillar": pillar, "timeframe": tf, "strategy": "PULLBACK", "direction": "LONG", "h1_trend": h1_trend, "score": ind["adx14"] + 5})
            elif ind["last_close"] < ind["ema200"] and ind["ema50"] <= ind["ema200"] and ind["adx14"] >= CONFIG["min_adx"] and ind["rsi14"] >= CONFIG["rsi_short_min"] and (tf == "1H" or h1_bear):
                candidates.append({**ind, "symbol": sym, "pillar": pillar, "timeframe": tf, "strategy": "PULLBACK", "direction": "SHORT", "h1_trend": h1_trend, "score": ind["adx14"] + 5})
            elif ind["atr14"] > 0 and ind["bar_range"] >= ind["atr14"] * 1.1 and ind["adx14"] >= 23:
                if ind["last_close"] > ind["donchian_high"] and 52 <= ind["rsi14"] <= 75 and (tf == "1H" or h1_bull):
                    candidates.append({**ind, "symbol": sym, "pillar": pillar, "timeframe": tf, "strategy": "BREAKOUT", "direction": "LONG", "h1_trend": h1_trend, "score": ind["adx14"] + 3})
                elif ind["last_close"] < ind["donchian_low"] and 25 <= ind["rsi14"] <= 48 and (tf == "1H" or h1_bear):
                    candidates.append({**ind, "symbol": sym, "pillar": pillar, "timeframe": tf, "strategy": "BREAKOUT", "direction": "SHORT", "h1_trend": h1_trend, "score": ind["adx14"] + 3})
            elif ind["adx14"] < 22:
                if ind["bar_low"] <= ind["bb_lower"] and ind["last_close"] > ind["prev_close"] and ind["rsi14"] <= 31 and (tf == "1H" or not h1_bear):
                    candidates.append({**ind, "symbol": sym, "pillar": pillar, "timeframe": tf, "strategy": "REVERSION", "direction": "LONG", "h1_trend": h1_trend, "score": 30 - ind["adx14"]})
                elif ind["bar_high"] >= ind["bb_upper"] and ind["last_close"] < ind["prev_close"] and ind["rsi14"] >= 69 and (tf == "1H" or not h1_bull):
                    candidates.append({**ind, "symbol": sym, "pillar": pillar, "timeframe": tf, "strategy": "REVERSION", "direction": "SHORT", "h1_trend": h1_trend, "score": 30 - ind["adx14"]})

        candidates.sort(key=lambda x: x["score"], reverse=True)

        for setup in candidates[: CONFIG["max_trades_per_scan"]]:
            verdict = audit_with_gemini(setup)
            if not verdict.get("approved") or float(verdict.get("confidence", 0)) < CONFIG["min_confidence"]:
                continue

            stake = round(max(1.0, equity * (CONFIG["risk_pct"] / 100.0)), 2)
            mult = 100 if setup["symbol"].startswith(("cry", "frxX")) else (200 if setup["symbol"].startswith("frx") else 100)
            ctype = "MULTUP" if setup["direction"] == "LONG" else "MULTDOWN"
            is_scalp = setup["strategy"] == "SCALP"

            async def place_order(m, st):
                nonlocal seq
                sl = 0 if is_scalp else round(min(st * 0.95, max(1.0, st * 0.5)), 2)
                tp = round(max(0.5, st * 0.05), 2) if is_scalp else round(min(st * 10, max(sl * CONFIG["min_rr"], 2.6)), 2)
                limit = {"take_profit": tp} if is_scalp else {"stop_loss": sl, "take_profit": tp}
                res = await deriv_rpc(
                    ws,
                    {
                        "buy": 1,
                        "price": st,
                        "parameters": {
                            "amount": st,
                            "basis": "stake",
                            "contract_type": ctype,
                            "currency": "USD",
                            "underlying_symbol": setup["symbol"],
                            "multiplier": m,
                            "limit_order": limit,
                        },
                    },
                    seq,
                )
                seq += 1
                return res, m, st, sl, tp

            try:
                buy_res, final_m, final_st, final_sl, final_tp = await place_order(mult, stake)
            except Exception as buy_err:
                msg = str(buy_err)
                rm = re.search(r"Accepts\s+([0-9,\s]+)", msg, re.I)
                cm = re.search(r"(?:Maximum stake allowed is|equal to or lower than)\s+([0-9.]+)", msg, re.I)
                if not rm and not cm:
                    raise
                healed_m = (
                    min((int(x.strip()) for x in rm.group(1).split(",") if x.strip().isdigit()), key=lambda x: abs(x - mult))
                    if rm
                    else mult
                )
                healed_st = round(min(stake, float(cm.group(1))), 2) if cm else stake
                buy_res, final_m, final_st, final_sl, final_tp = await place_order(healed_m, healed_st)

            state["cooldowns"][f"{setup['symbol']}_{setup['timeframe']}"] = now
            cid = buy_res.get("buy", {}).get("contract_id")
            risk_txt = f"No-SL / TP +${final_tp}" if is_scalp else f"SL -${final_sl} / TP +${final_tp}"
            send_telegram(
                f"EXECUTED [{setup['pillar']} | {setup['strategy']} | {setup['timeframe']}]\n"
                f"{setup['direction']} {setup['symbol']} | Conf: {verdict.get('confidence')}%\n"
                f"Equity: ${equity:.2f} | Stake: ${final_st} (x{final_m}) | {risk_txt} | #{cid}\n"
                f"{verdict.get('reasoning', '')}"
            )

    save_state(state)


async def main():
    test_only = "--test" in sys.argv
    loop_mode = "--loop" in sys.argv
    while True:
        try:
            await run_once(test_only=test_only)
        except Exception as e:
            send_telegram(f"DESK ERROR: {e}")
        if not loop_mode:
            break
        await asyncio.sleep(900)


if __name__ == "__main__":
    asyncio.run(main())