mod fx_monitor;
mod dashboard;
mod telegram;

use alpha_core::{CrashBoomConfig, CrashBoomDetector, Signal, SignalAction};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use dashboard::{spawn_dashboard_server, DashboardState, TradeRecord};
use std::env;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use fx_monitor::FxMomentumMonitor;
use telegram::TelegramNotifier;
use tokio::time::{interval, sleep};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};

const DEFAULT_WS_URL: &str = "wss://api.derivws.com/trading/v1/options/ws/public";

#[derive(Debug, Clone)]
struct PaperPosition {
    contract_type: &'static str,
    entry_price: f64,
    stake: f64,
    multiplier: u32,
}

#[derive(Debug, Default)]
struct PaperStats {
    wins: u32,
    losses: u32,
    total_pnl: f64,
}

impl PaperStats {
    fn win_rate(&self) -> f64 {
        let total = self.wins + self.losses;
        if total == 0 {
            0.0
        } else {
            (self.wins as f64 / total as f64) * 100.0
        }
    }
}

#[tokio::main]
async fn main() {
    let ws_url = env::var("DERIV_WS_URL").unwrap_or_else(|_| DEFAULT_WS_URL.to_string());
    let paper_mode = env::var("PAPER_MODE")
        .map(|v| v.to_lowercase() != "false" && v != "0")
        .unwrap_or(true);
    let initial_balance: f64 = env::var("VIRTUAL_BALANCE")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1000.0);
    let multiplier: u32 = env::var("MULTIPLIER")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(50);

    let tg = TelegramNotifier::from_env();
    println!(
        "[ENGINE] Mode: {} | Strategy: SPIKE_CATCH | Multiplier: {}x | Start Balance: ${:.2}",
        if paper_mode { "PAPER (P&L TRACKER)" } else { "LIVE" },
        multiplier,
        initial_balance
    );

    let mut daily_start_balance: Option<f64> = Some(initial_balance);
    let mut current_balance: f64 = initial_balance;
    let mut open_contracts: HashMap<String, i64> = HashMap::new();
    let mut paper_positions: HashMap<String, PaperPosition> = HashMap::new();
    let mut paper_stats = PaperStats::default();
    let mut last_prices: HashMap<String, f64> = HashMap::new();
    let dash_state = Arc::new(Mutex::new(DashboardState::new(
        if paper_mode { "PAPER" } else { "LIVE" },
        multiplier,
        initial_balance,
    )));
    spawn_dashboard_server(Arc::clone(&dash_state), 8080);
    let mut fx_monitors: HashMap<String, FxMomentumMonitor> = HashMap::new();
    for sym in ["frxXAUUSD", "frxXAGUSD", "frxEURUSD", "frxGBPUSD", "frxUSDJPY"] {
        fx_monitors.insert(sym.to_string(), FxMomentumMonitor::new(sym, 60));
    }

    let mut detectors: HashMap<String, CrashBoomDetector> = HashMap::new();
    detectors.insert(
        "BOOM1000".to_string(),
        CrashBoomDetector::new(CrashBoomConfig::boom_1000_default()),
    );
    detectors.insert(
        "CRASH1000".to_string(),
        CrashBoomDetector::new(CrashBoomConfig::crash_1000_default()),
    );

    let mut backoff_secs: u64 = 5;

    loop {
        println!("[ENGINE] Connecting to {} ...", ws_url);

        let mut request = match ws_url.as_str().into_client_request() {
            Ok(req) => req,
            Err(e) => {
                eprintln!("[ENGINE] Invalid WS URL: {}", e);
                sleep(Duration::from_secs(backoff_secs)).await;
                continue;
            }
        };

        let headers = request.headers_mut();
        headers.insert("Origin", "https://app.deriv.com".parse().unwrap());
        headers.insert(
            "User-Agent",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
                .parse()
                .unwrap(),
        );

        match connect_async(request).await {
            Ok((ws_stream, _)) => {
                println!("[ENGINE] Connected.");
                backoff_secs = 5;

                if let Some(ref notifier) = tg {
                    notifier.send_async(format!(
                        "<b>[ALPHA DESK v3]</b> Connected ({})\nStrategy: <code>SPIKE_CATCH</code> | Multiplier: <code>{}x</code>\nBalance: <b>${:.2}</b> | Symbols: <code>BOOM1000, CRASH1000</code>",
                        if paper_mode { "PAPER + P&L TRACKER" } else { "LIVE TRADING" },
                        multiplier,
                        current_balance
                    ));
                }

                let (mut write, mut read) = ws_stream.split();

                for sym in ["BOOM1000", "CRASH1000", "frxXAUUSD", "frxXAGUSD", "frxEURUSD", "frxGBPUSD", "frxUSDJPY"] {
                    let sub = json!({ "ticks": sym, "subscribe": 1 });
                    let _ = write.send(Message::Text(sub.to_string())).await;
                }

                let mut ping_timer = interval(Duration::from_secs(30));

                loop {
                    tokio::select! {
                        _ = ping_timer.tick() => {
                            if write.send(Message::Text(json!({ "ping": 1 }).to_string())).await.is_err() {
                                eprintln!("[ENGINE] Ping failed; reconnecting...");
                                break;
                            }
                        }
                        msg = read.next() => {
                            match msg {
                                Some(Ok(Message::Text(text))) => {
                                    if let Ok(v) = serde_json::from_str::<Value>(&text) {
                                        if let Some(out_msg) = handle_message(
                                            v,
                                            &mut current_balance,
                                            &mut daily_start_balance,
                                            &mut detectors,
                                            &mut fx_monitors,
                                            &mut open_contracts,
                                            &mut paper_positions,
                                            &mut paper_stats,
                                            &mut last_prices,
                                            &dash_state,
                                            paper_mode,
                                            multiplier,
                                            &tg,
                                        ) {
                                            if write.send(Message::Text(out_msg.to_string())).await.is_err() {
                                                eprintln!("[ENGINE] Order send failed; reconnecting...");
                                                break;
                                            }
                                        }
                                    }
                                }
                                Some(Err(e)) => {
                                    eprintln!("[ENGINE] WS error: {}", e);
                                    break;
                                }
                                None => {
                                    eprintln!("[ENGINE] WS closed by server.");
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            Err(e) => {
                eprintln!("[ENGINE] Connect error: {} (retrying in {}s)", e, backoff_secs);
            }
        }

        sleep(Duration::from_secs(backoff_secs)).await;
        backoff_secs = (backoff_secs * 2).min(60);
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_message(
    v: Value,
    current_balance: &mut f64,
    daily_start_balance: &mut Option<f64>,
    detectors: &mut HashMap<String, CrashBoomDetector>,
    fx_monitors: &mut HashMap<String, FxMomentumMonitor>,
    open_contracts: &mut HashMap<String, i64>,
    paper_positions: &mut HashMap<String, PaperPosition>,
    paper_stats: &mut PaperStats,
    last_prices: &mut HashMap<String, f64>,
    dash_state: &Arc<Mutex<DashboardState>>,
    paper_mode: bool,
    multiplier: u32,
    tg: &Option<TelegramNotifier>,
) -> Option<Value> {
    let msg_type = v.get("msg_type").and_then(|t| t.as_str()).unwrap_or("");
    match msg_type {
        "buy" => {
            if let Some(buy_obj) = v.get("buy") {
                let cid = buy_obj.get("contract_id").and_then(|c| c.as_i64()).unwrap_or(0);
                let bal = buy_obj.get("balance_after").and_then(|b| b.as_f64()).unwrap_or(*current_balance);
                let sym = v.pointer("/echo_req/parameters/underlying_symbol")
                    .and_then(|s| s.as_str())
                    .unwrap_or("UNKNOWN")
                    .to_string();
                *current_balance = bal;
                if cid > 0 {
                    open_contracts.insert(sym.clone(), cid);
                }
                let msg = format!(
                    "<b>[EXECUTED BUY] {}</b>\nContract ID: <code>{}</code>\nBalance After: <b>${:.2}</b>",
                    sym, cid, bal
                );
                println!("[BUY CONFIRMED] {} | contract_id={} | balance=${:.2}", sym, cid, bal);
                if let Ok(mut d) = dash_state.lock() {
                    d.balance = bal;
                    d.open_positions.insert(sym.clone(), cid.to_string());
                    d.push_scan(&sym, &format!("LIVE BUY executed (cid={})", cid));
                }
                if let Some(n) = tg { n.send_async(msg); }
            }
            None
        }
        "sell" => {
            if let Some(sell_obj) = v.get("sell") {
                let bal = sell_obj.get("balance_after").and_then(|b| b.as_f64()).unwrap_or(*current_balance);
                let sold_for = sell_obj.get("sold_for").and_then(|s| s.as_f64()).unwrap_or(0.0);
                *current_balance = bal;
                let msg = format!(
                    "<b>[EXECUTED SELL]</b>\nSold For: <b>${:.2}</b>\nBalance After: <b>${:.2}</b>",
                    sold_for, bal
                );
                println!("[SELL CONFIRMED] sold_for=${:.2} | balance=${:.2}", sold_for, bal);
                if let Ok(mut d) = dash_state.lock() {
                    d.balance = bal;
                    d.push_scan("ACCOUNT", &format!("LIVE SELL executed (sold_for=${:.2})", sold_for));
                }
                if let Some(n) = tg { n.send_async(msg); }
            }
            None
        }
        "tick" => {
            let (Some(sym), Some(quote)) = (
                v.pointer("/tick/symbol").and_then(|s| s.as_str()),
                v.pointer("/tick/quote").and_then(|q| q.as_f64()),
            ) else {
                return None;
            };
            last_prices.insert(sym.to_string(), quote);
            if let Ok(mut d) = dash_state.lock() { d.prices.insert(sym.to_string(), quote); }
            if let Some(fx) = fx_monitors.get_mut(sym) {
                if let Some((dir, z, price)) = fx.on_tick(quote) {
                    let msg = format!(
                        "<b>[FX/METAL SIGNAL] {}</b>\nDirection: <code>{}</code> | Price: <code>{:.5}</code> | Z: <code>{:.2}</code>",
                        sym, dir, price, z
                    );
                    println!("[FX/METAL] {} | {} | price={:.5} | z={:.2}", sym, dir, price, z);
                    if let Some(n) = tg { n.send_async(msg); }
                }
                return None;
            }
            let detector = detectors.get_mut(sym)?;
            let sig = detector.on_tick(
                quote,
                *current_balance,
                daily_start_balance.unwrap_or(*current_balance),
            );
            if sig.action == SignalAction::Hold {
                return None;
            }
            process_signal(
                &sig,
                quote,
                current_balance,
                open_contracts,
                paper_positions,
                paper_stats,
                paper_mode,
                multiplier,
                tg,
            )
        }
        "ping" => None,
        "error" => {
            eprintln!("[DERIV ERROR] {:?}", v.get("error"));
            if let Some(n) = tg {
                n.send_async(format!("<b>[DERIV ERROR]</b> <code>{:?}</code>", v.get("error")));
            }
            None
        }
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn process_signal(
    sig: &Signal,
    quote: f64,
    current_balance: &mut f64,
    open_contracts: &mut HashMap<String, i64>,
    paper_positions: &mut HashMap<String, PaperPosition>,
    paper_stats: &mut PaperStats,
    paper_mode: bool,
    multiplier: u32,
    tg: &Option<TelegramNotifier>,
) -> Option<Value> {
    match sig.action {
        SignalAction::EnterSpikeCatch | SignalAction::EnterDriftRide => {
            if open_contracts.contains_key(&sig.symbol) {
                return None;
            }

            let contract_type = match sig.action {
                // Catching the spike: BOOM spikes UP (MULTUP), CRASH spikes DOWN (MULTDOWN)
                SignalAction::EnterSpikeCatch => {
                    if sig.symbol.starts_with("BOOM") { "MULTUP" } else { "MULTDOWN" }
                }
                // Riding the drift: BOOM drifts DOWN (MULTDOWN), CRASH drifts UP (MULTUP)
                _ => {
                    if sig.symbol.starts_with("BOOM") { "MULTDOWN" } else { "MULTUP" }
                }
            };

            let stake = (sig.stake_usd * 100.0).round() / 100.0;

            let text = format!(
                "<b>[{} {}] {}</b>\nType: <code>{}</code> ({}x) | Entry: <code>{:.4}</code>\nStake: <b>${:.2}</b> | Z: <code>{:.2}</code> | Conf: <code>{:.0}%</code>\n{}",
                if paper_mode { "PAPER BUY" } else { "LIVE BUY" },
                sig.symbol,
                sig.action_label(),
                contract_type,
                multiplier,
                quote,
                stake,
                sig.z_score,
                sig.confidence * 100.0,
                sig.reason
            );
            println!(
                "[ORDER] {} | {} | {} | entry={:.4} | stake=${:.2}",
                if paper_mode { "PAPER" } else { "LIVE" },
                sig.symbol,
                contract_type,
                quote,
                stake
            );
            if let Some(n) = tg { n.send_async(text); }

            if paper_mode {
                open_contracts.insert(sig.symbol.clone(), -1);
                paper_positions.insert(
                    sig.symbol.clone(),
                    PaperPosition {
                        contract_type,
                        entry_price: quote,
                        stake,
                        multiplier,
                    },
                );
                return None;
            }

            Some(json!({
                "buy": "1",
                "price": stake,
                "parameters": {
                    "amount": stake,
                    "basis": "stake",
                    "contract_type": contract_type,
                    "currency": "USD",
                    "multiplier": multiplier,
                    "underlying_symbol": sig.symbol
                }
            }))
        }
        SignalAction::EmergencyExit => {
            let cid = open_contracts.remove(&sig.symbol);

            if paper_mode {
                if let Some(pos) = paper_positions.remove(&sig.symbol) {
                    let price_move_pct = match pos.contract_type {
                        "MULTUP" => (quote - pos.entry_price) / pos.entry_price,
                        "MULTDOWN" => (pos.entry_price - quote) / pos.entry_price,
                        _ => 0.0,
                    };
                    let raw_pnl = pos.stake * price_move_pct * (pos.multiplier as f64);
                    let pnl = raw_pnl.max(-pos.stake);

                    *current_balance += pnl;
                    paper_stats.total_pnl += pnl;
                    if pnl >= 0.0 {
                        paper_stats.wins += 1;
                    } else {
                        paper_stats.losses += 1;
                    }

                    let badge = if pnl >= 0.0 { "WIN" } else { "LOSS" };
                    let text = format!(
                        "<b>[PAPER EXIT - {}] {}</b>\nEntry: <code>{:.4}</code> → Exit: <code>{:.4}</code>\nP&L: <b>{:+.2} USD</b>\nBalance: <b>${:.2}</b> | Net: <b>{:+.2}</b>\nW/L: <code>{}/{}</code> (<b>{:.1}%</b>)\nReason: {}",
                        badge,
                        sig.symbol,
                        pos.entry_price,
                        quote,
                        pnl,
                        *current_balance,
                        paper_stats.total_pnl,
                        paper_stats.wins,
                        paper_stats.losses,
                        paper_stats.win_rate(),
                        sig.reason
                    );
                    println!(
                        "[PAPER EXIT {}] {} | entry={:.4} -> exit={:.4} | pnl={:+.2} | bal=${:.2} | W/L={}/{} ({:.1}%)",
                        badge, sig.symbol, pos.entry_price, quote, pnl, *current_balance,
                        paper_stats.wins, paper_stats.losses, paper_stats.win_rate()
                    );
                    if let Some(n) = tg { n.send_async(text); }
                }
                return None;
            }

            let text = format!(
                "<b>[LIVE EXIT] {}</b>\nReason: {}",
                sig.symbol, sig.reason
            );
            println!("[EXIT] {} | contract_id={:?} | {}", sig.symbol, cid, sig.reason);
            if let Some(n) = tg { n.send_async(text); }

            if let Some(id) = cid {
                if id > 0 {
                    return Some(json!({
                        "sell": id,
                        "price": 0
                    }));
                }
            }
            None
        }
        _ => None,
    }
}

trait SignalExt {
    fn action_label(&self) -> &'static str;
}
impl SignalExt for Signal {
    fn action_label(&self) -> &'static str {
        match self.action {
            SignalAction::EnterDriftRide => "EnterDriftRide",
            SignalAction::EnterSpikeCatch => "EnterSpikeCatch",
            SignalAction::EmergencyExit => "EmergencyExit",
            SignalAction::Hold => "Hold",
        }
    }
}
