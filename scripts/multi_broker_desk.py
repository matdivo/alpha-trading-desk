import json
import os
import traceback
import ccxt
import numpy as np
import pandas as pd
import requests
from websocket import create_connection

TG_BOT_TOKEN = os.environ["TG_BOT_TOKEN"]
DEFAULT_CHAT_ID = os.environ["DEFAULT_CHAT_ID"]
IS_DEMO = os.environ.get("IS_DEMO", "true").lower() == "true"
CREDS_MAP = json.loads(os.environ.get("ACCOUNTS_CREDENTIALS_JSON", "{}"))
DERIV_WS_URL = "wss://ws.derivws.com/websockets/v3?app_id=1089"


def send_tg(chat_id: str, text: str):
    requests.post(
        f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendMessage",
        json={"chat_id": chat_id, "text": text[:3950]},
        timeout=15,
    )


def compute_indicators(df: pd.DataFrame, params: dict) -> dict:
    close = df["close"].astype(float)
    high = df["high"].astype(float)
    low = df["low"].astype(float)

    ema_fast = close.ewm(span=int(params.get("ema_fast", 50)), adjust=False).mean().iloc[-1]
    ema_slow = close.ewm(span=int(params.get("ema_slow", 200)), adjust=False).mean().iloc[-1]

    delta = close.diff()
    gain = delta.clip(lower=0).rolling(14).mean()
    loss = (-delta.clip(upper=0)).rolling(14).mean()
    rsi = (100 - (100 / (1 + (gain / loss.replace(0, np.nan))))).iloc[-1]

    tr = pd.concat([high - low, (high - close.shift()).abs(), (low - close.shift()).abs()], axis=1).max(axis=1)
    atr = tr.rolling(14).mean().iloc[-1]

    return {
        "last_close": round(float(close.iloc[-1]), 5),
        "ema_fast": round(float(ema_fast), 5),
        "ema_slow": round(float(ema_slow), 5),
        "rsi14": round(float(rsi), 2),
        "atr14": round(float(atr), 5),
    }


def calc_size(equity: float, risk_pct: float, entry: float, stop_loss: float) -> float:
    stop_dist = abs(entry - stop_loss)
    if stop_dist <= 0:
        raise ValueError("Stop-loss distance must be > 0")
    return (equity * (risk_pct / 100.0)) / stop_dist


def get_binance_client(cfg: dict):
    ex = ccxt.binanceusdm({
        "apiKey": cfg["key"],
        "secret": cfg["secret"],
        "enableRateLimit": True,
    })
    if IS_DEMO:
        ex.enable_demo_trading(True)
    return ex


def deriv_rpc(token: str, payload: dict) -> dict:
    ws = create_connection(DERIV_WS_URL, timeout=15)
    try:
        ws.send(json.dumps({"authorize": token}))
        auth_res = json.loads(ws.recv())
        if "error" in auth_res:
            raise RuntimeError(f"Deriv Auth Error: {auth_res['error']['message']}")
        ws.send(json.dumps(payload))
        res = json.loads(ws.recv())
        if "error" in res:
            raise RuntimeError(f"Deriv API Error: {res['error']['message']}")
        return res
    finally:
        ws.close()


def get_valid_deriv_multiplier(token: str, symbol: str, desired_mult: int) -> int:
    try:
        res = deriv_rpc(token, {"contracts_for": symbol, "currency": "USD", "product_type": "basic"})
        available = res.get("contracts_for", {}).get("available", [])
        mult_contract = next((c for c in available if c.get("contract_type") == "MULTUP"), None)
        if mult_contract and mult_contract.get("multiplier_range"):
            valid_list = [int(m) for m in mult_contract["multiplier_range"]]
            return min(valid_list, key=lambda x: abs(x - desired_mult))
    except Exception:
        pass
    if symbol.startswith("R_") or symbol.startswith("1HZ"):
        return 80
    if symbol.startswith("cry"):
        return 20
    return 50


def scan_markets(chat_id: str, params: dict):
    rsi_long = float(params.get("rsi_long_max", 42))
    rsi_short = float(params.get("rsi_short_min", 58))
    active_types = {cfg.get("type") for cfg in CREDS_MAP.values()}
    candidates = []

    if "binance" in active_types:
        try:
            bn = ccxt.binanceusdm({"enableRateLimit": True})
            for sym in ["BTC/USDT", "ETH/USDT", "SOL/USDT"]:
                ohlcv = bn.fetch_ohlcv(sym, timeframe="1h", limit=220)
                df = pd.DataFrame(ohlcv, columns=["ts", "open", "high", "low", "close", "vol"])
                candidates.append(("binance", sym, compute_indicators(df, params)))
        except Exception as e:
            send_tg(chat_id, f"Binance scan warning: {e}")

    if "deriv" in active_types or not active_types:
        try:
            ws = create_connection(DERIV_WS_URL, timeout=15)
            deriv_symbols = ["R_75", "R_100", "1HZ75V", "cryBTCUSD", "cryETHUSD", "frxXAUUSD", "frxEURUSD"]
            for sym in deriv_symbols:
                ws.send(json.dumps({
                    "ticks_history": sym,
                    "adjust_start_time": 1,
                    "count": 220,
                    "end": "latest",
                    "granularity": 3600,
                    "style": "candles",
                }))
                res = json.loads(ws.recv())
                candles = res.get("candles", [])
                if len(candles) >= 200:
                    df = pd.DataFrame(candles)[["open", "high", "low", "close"]]
                    candidates.append(("deriv", sym, compute_indicators(df, params)))
            ws.close()
        except Exception as e:
            send_tg(chat_id, f"Deriv scan warning: {e}")

    prop_cfg = next((c for c in CREDS_MAP.values() if c.get("type") == "propfirm"), None)
    if prop_cfg:
        try:
            headers = {"auth-token": prop_cfg["metaapi_token"]}
            acct_id = prop_cfg["metaapi_account_id"]
            for sym in ["XAUUSD", "EURUSD", "NAS100"]:
                r = requests.get(
                    f"https://mt-market-data-client-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/{acct_id}/historical-market-data/symbols/{sym}/timeframes/1h/candles",
                    headers=headers,
                    params={"limit": 220},
                    timeout=20,
                )
                if r.status_code == 200:
                    rows = r.json()
                    if len(rows) >= 200:
                        df = pd.DataFrame(rows)[["open", "high", "low", "close"]]
                        candidates.append(("propfirm", sym, compute_indicators(df, params)))
        except Exception as e:
            send_tg(chat_id, f"Prop Firm scan warning: {e}")

    triggered = 0
    for asset_class, symbol, ind in candidates:
        bullish = (
            ind["last_close"] > ind["ema_slow"]
            and ind["ema_fast"] >= ind["ema_slow"]
            and ind["rsi14"] <= rsi_long
        )
        bearish = (
            ind["last_close"] < ind["ema_slow"]
            and ind["ema_fast"] <= ind["ema_slow"]
            and ind["rsi14"] >= rsi_short
        )
        if bullish or bearish:
            triggered += 1
            snap = {"asset_class": asset_class, "symbol": symbol, "timeframe": "1H", **ind}
            send_tg(chat_id, f"SETUP DETECTED ({asset_class.upper()} - {symbol}):\n/eval {json.dumps(snap)}")

    if triggered == 0:
        summary = ", ".join(f"{s} (RSI {i['rsi14']})" for _, s, i in candidates[:5])
        send_tg(
            chat_id,
            f"1H Scan Complete ({len(candidates)} markets checked): No EMA/RSI pullback setups right now.\nSample: {summary}",
        )


def execute_across_accounts(sig: dict, registered_accounts: list, params: dict) -> list[str]:
    logs = []
    target_class = sig["assetClass"]

    for acct_key, cfg in CREDS_MAP.items():
        if cfg.get("type") != target_class:
            continue

        reg = next((a for a in registered_accounts if a["accountKey"] == acct_key), None)
        if reg and reg.get("active") == 0:
            continue

        try:
            if target_class == "binance":
                ex = get_binance_client(cfg)
                bal = ex.fetch_balance()
                equity = float(bal["total"].get("USDT", 0.0))
                qty = round(calc_size(equity, sig["riskPct"], sig["entryPrice"], sig["stopLoss"]), 3)
                side = "buy" if sig["direction"] == "LONG" else "sell"
                exit_side = "sell" if sig["direction"] == "LONG" else "buy"

                order = ex.create_order(sig["symbol"], "market", side, qty)
                ex.create_order(
                    sig["symbol"], "STOP_MARKET", exit_side, qty,
                    params={"stopPrice": sig["stopLoss"], "closePosition": True},
                )
                ex.create_order(
                    sig["symbol"], "TAKE_PROFIT_MARKET", exit_side, qty,
                    params={"stopPrice": sig["takeProfit"], "closePosition": True},
                )
                logs.append(f"[{acct_key}] Filled {side.upper()} {qty} {sig['symbol']} (Eq: ${equity:.2f}) | ID: {order['id']}")

            elif target_class == "deriv":
                bal_res = deriv_rpc(cfg["token"], {"balance": 1})
                equity = float(bal_res["balance"]["balance"])
                stake = round(max(1.0, equity * (sig["riskPct"] / 100.0)), 2)
                desired_mult = int(params.get("deriv_multiplier", 50))
                mult = get_valid_deriv_multiplier(cfg["token"], sig["symbol"], desired_mult)
                contract_type = "MULTUP" if sig["direction"] == "LONG" else "MULTDOWN"

                entry = float(sig["entryPrice"])
                stop_pct = abs(entry - float(sig["stopLoss"])) / entry if entry > 0 else 0.01
                tp_pct = abs(float(sig["takeProfit"]) - entry) / entry if entry > 0 else 0.025
                sl_dollars = round(min(stake * 0.95, max(1.0, stake * stop_pct * mult)), 2)
                tp_dollars = round(max(sl_dollars * float(params.get("min_rr", 2.4)), stake * tp_pct * mult), 2)

                buy_res = deriv_rpc(cfg["token"], {
                    "buy": 1,
                    "price": stake,
                    "parameters": {
                        "amount": stake,
                        "basis": "stake",
                        "contract_type": contract_type,
                        "currency": "USD",
                        "symbol": sig["symbol"],
                        "multiplier": mult,
                        "limit_order": {
                            "stop_loss": sl_dollars,
                            "take_profit": tp_dollars,
                        },
                    },
                })
                cid = buy_res["buy"]["contract_id"]
                logs.append(
                    f"[{acct_key}] Opened {contract_type} {sig['symbol']} | Stake: ${stake} (x{mult}) | "
                    f"SL: -${sl_dollars} / TP: +${tp_dollars} | Contract #{cid}"
                )

            elif target_class == "propfirm":
                headers = {"auth-token": cfg["metaapi_token"], "Content-Type": "application/json"}
                acct_id = cfg["metaapi_account_id"]
                base_client = f"https://mt-client-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/{acct_id}"

                acct_info = requests.get(f"{base_client}/account-information", headers=headers, timeout=15).json()
                equity = float(acct_info.get("equity", 0))
                balance = float(acct_info.get("balance", equity))

                max_dd_pct = float(params.get("prop_max_daily_dd_pct", 3.0))
                if balance > 0 and ((balance - equity) / balance) * 100.0 >= max_dd_pct:
                    logs.append(f"[{acct_key}] BLOCKED: Daily drawdown guard ({max_dd_pct}%) active.")
                    continue

                contract_size = 100.0 if "XAU" in sig["symbol"] else (1.0 if "NAS" in sig["symbol"] else 100000.0)
                raw_lots = calc_size(equity, sig["riskPct"], sig["entryPrice"], sig["stopLoss"]) / contract_size
                lots = round(max(0.01, raw_lots), 2)

                trade_payload = {
                    "actionType": "ORDER_TYPE_BUY" if sig["direction"] == "LONG" else "ORDER_TYPE_SELL",
                    "symbol": sig["symbol"],
                    "volume": lots,
                    "stopLoss": sig["stopLoss"],
                    "takeProfit": sig["takeProfit"],
                    "comment": f"AIDesk#{sig['id']}",
                }
                r = requests.post(f"{base_client}/trade", headers=headers, json=trade_payload, timeout=20)
                r.raise_for_status()
                logs.append(f"[{acct_key}] MT5 Filled {lots} lots {sig['symbol']} (Eq: ${equity:.2f})")
        except Exception as exc:
            logs.append(f"[{acct_key}] EXECUTION ERROR: {exc}")

    return logs


def run_profit_sweep(registered_accounts: list, params: dict) -> list[str]:
    sweep_ratio = float(params.get("sweep_ratio", 0.50))
    reports = []

    for acct in registered_accounts:
        acct_key = acct["accountKey"]
        hwm = float(acct["highWaterMark"])
        cfg = CREDS_MAP.get(acct_key)
        if not cfg:
            continue

        try:
            if cfg["type"] == "binance":
                ex = get_binance_client(cfg)
                bal = ex.fetch_balance()
                eq = float(bal["total"].get("USDT", 0.0))
                if eq > hwm:
                    gain = eq - hwm
                    sweep_amt = round(gain * sweep_ratio, 2)
                    new_hwm = round(hwm + (gain - sweep_amt), 2)
                    if sweep_amt >= 1.0 and not IS_DEMO:
                        ex.transfer("USDT", sweep_amt, "future", "spot")
                    reports.append(
                        f"[{acct_key}] NEW HWM! Gain +${gain:.2f} | 50% Reserve: ${sweep_amt:.2f} | Compounding Base: ${new_hwm:.2f}\n"
                        f"Lock ledger: /updatehwm {acct_key} {new_hwm} {sweep_amt}"
                    )
                else:
                    reports.append(f"[{acct_key}] Eq ${eq:.2f} <= HWM ${hwm:.2f} (No sweep)")

            elif cfg["type"] == "deriv":
                eq = float(deriv_rpc(cfg["token"], {"balance": 1})["balance"]["balance"])
                if eq > hwm:
                    gain = eq - hwm
                    sweep_amt = round(gain * sweep_ratio, 2)
                    new_hwm = round(hwm + (gain - sweep_amt), 2)
                    reports.append(
                        f"[{acct_key}] Deriv Gain +${gain:.2f} | 50% Reserve: ${sweep_amt:.2f}\n"
                        f"Lock ledger: /updatehwm {acct_key} {new_hwm} {sweep_amt}"
                    )
                else:
                    reports.append(f"[{acct_key}] Eq ${eq:.2f} <= HWM ${hwm:.2f} (No sweep)")

            elif cfg["type"] == "propfirm":
                headers = {"auth-token": cfg["metaapi_token"]}
                acct_id = cfg["metaapi_account_id"]
                info = requests.get(
                    f"https://mt-client-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/{acct_id}/account-information",
                    headers=headers,
                    timeout=15,
                ).json()
                eq = float(info.get("equity", 0))
                reports.append(f"[{acct_key}] Prop Firm Equity: ${eq:.2f} (Keep profits in account until payout day)")
        except Exception as exc:
            reports.append(f"[{acct_key}] Sweep check error: {exc}")

    return reports


def flatten_all_positions() -> list[str]:
    results = []
    for acct_key, cfg in CREDS_MAP.items():
        atype = cfg.get("type")
        try:
            if atype == "binance":
                ex = get_binance_client(cfg)
                for pos in ex.fetch_positions():
                    amt = abs(float(pos.get("contracts") or 0))
                    if amt > 0:
                        close_side = "sell" if pos["side"] == "long" else "buy"
                        ex.create_order(pos["symbol"], "market", close_side, amt, params={"reduceOnly": True})
                        results.append(f"[{acct_key}] Closed {pos['symbol']} ({amt})")

            elif atype == "deriv":
                deriv_rpc(cfg["token"], {"sell_expired": 1})
                portfolio = deriv_rpc(cfg["token"], {"portfolio": 1}).get("portfolio", {}).get("contracts", [])
                for c in portfolio:
                    deriv_rpc(cfg["token"], {"sell": int(c["contract_id"]), "price": 0})
                    results.append(f"[{acct_key}] Sold Deriv contract #{c['contract_id']}")

            elif atype == "propfirm":
                headers = {"auth-token": cfg["metaapi_token"], "Content-Type": "application/json"}
                acct_id = cfg["metaapi_account_id"]
                base_client = f"https://mt-client-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/{acct_id}"
                positions = requests.get(f"{base_client}/positions", headers=headers, timeout=15).json()
                for p in positions:
                    requests.post(
                        f"{base_client}/trade",
                        headers=headers,
                        json={"actionType": "POSITION_CLOSE_ID", "positionId": p["id"]},
                        timeout=15,
                    )
                    results.append(f"[{acct_key}] Closed MT5 position #{p['id']}")
        except Exception as exc:
            results.append(f"[{acct_key}] Flatten error: {exc}")

    return results


def main():
    mode = os.environ.get("MODE", "scan_now")
    payload = json.loads(os.environ.get("PAYLOAD_JSON", "{}"))
    chat_id = str(payload.get("chatId") or DEFAULT_CHAT_ID)
    params = payload.get("params", {})
    registered_accounts = payload.get("accounts", [])

    try:
        if mode == "execute_multi":
            logs = execute_across_accounts(payload["signal"], registered_accounts, params)
            send_tg(chat_id, "EXECUTION REPORT:\n" + ("\n".join(logs) if logs else "No active matching accounts."))
        elif mode == "sweep_profits":
            reports = run_profit_sweep(registered_accounts, params)
            send_tg(chat_id, "50/50 PROFIT SWEEP REPORT:\n" + ("\n".join(reports) if reports else "No accounts configured."))
        elif mode == "kill_all":
            kill_logs = flatten_all_positions()
            send_tg(chat_id, "KILL-SWITCH REPORT:\n" + ("\n".join(kill_logs) if kill_logs else "All accounts flat."))
        else:
            scan_markets(chat_id, params)
    except Exception as exc:
        send_tg(chat_id, f"WORKER ERROR:\n{exc}\n\n{traceback.format_exc()[-500:]}")
        raise


if __name__ == "__main__":
    main()