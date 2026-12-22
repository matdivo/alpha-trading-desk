mod telegram;

use alpha_core::{CrashBoomConfig, CrashBoomDetector, SignalAction};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::time::Duration;
use telegram::TelegramNotifier;
use tokio::time::{interval, sleep};
use tokio_tungstenite::{connect_async, tungstenite::Message};

#[tokio::main]
async fn main() {
    let app_id = env::var("DERIV_APP_ID").unwrap_or_else(|_| "1089".to_string());
    let token = env::var("DERIV_API_TOKEN").expect("Set DERIV_API_TOKEN in env");
    let ws_url = format!("wss://ws.derivws.com/websockets/v3?app_id={}", app_id);

    let tg = TelegramNotifier::from_env();
    if tg.is_some() {
        println!("[TELEGRAM] Alert bridge active.");
    } else {
        println!("[TELEGRAM] Disabled (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to enable).");
    }

    let mut daily_start_balance: Option<f64> = None;
    let mut current_balance: f64 = 0.0;

    let mut detectors: HashMap<String, CrashBoomDetector> = HashMap::new();
    detectors.insert(
        "BOOM1000".to_string(),
        CrashBoomDetector::new(CrashBoomConfig::boom_1000_default()),
    );
    detectors.insert(
        "CRASH1000".to_string(),
        CrashBoomDetector::new(CrashBoomConfig::crash_1000_default()),
    );

    loop {
        println!("[ENGINE] Connecting to Deriv WS...");
        match connect_async(&ws_url).await {
            Ok((ws_stream, _)) => {
                println!("[ENGINE] Connected.");
                if let Some(ref notifier) = tg {
                    notifier.send_async("<b>[ALPHA DESK v3]</b> Connected to Deriv WS (BOOM1000 / CRASH1000).".to_string());
                }
                let (mut write, mut read) = ws_stream.split();

                let auth_msg = json!({ "authorize": token });
                if write.send(Message::Text(auth_msg.to_string())).await.is_err() {
                    continue;
                }

                for sym in ["BOOM1000", "CRASH1000"] {
                    let sub = json!({ "ticks": sym, "subscribe": 1 });
                    let _ = write.send(Message::Text(sub.to_string())).await;
                }

                let mut ping_timer = interval(Duration::from_secs(30));

                loop {
                    tokio::select! {
                        _ = ping_timer.tick() => {
                            let ping = json!({ "ping": 1 });
                            if write.send(Message::Text(ping.to_string())).await.is_err() {
                                eprintln!("[ENGINE] Ping failed; reconnecting...");
                                break;
                            }
                        }
                        msg = read.next() => {
                            match msg {
                                Some(Ok(Message::Text(text))) => {
                                    if let Ok(v) = serde_json::from_str::<Value>(&text) {
                                        handle_message(
                                            v,
                                            &mut current_balance,
                                            &mut daily_start_balance,
                                            &mut detectors,
                                            &tg,
                                        );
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
            Err(e) => eprintln!("[ENGINE] Connect error: {}", e),
        }

        sleep(Duration::from_secs(5)).await;
    }
}

fn handle_message(
    v: Value,
    current_balance: &mut f64,
    daily_start_balance: &mut Option<f64>,
    detectors: &mut HashMap<String, CrashBoomDetector>,
    tg: &Option<TelegramNotifier>,
) {
    let msg_type = v.get("msg_type").and_then(|t| t.as_str()).unwrap_or("");
    match msg_type {
        "authorize" => {
            if let Some(bal) = v.pointer("/authorize/balance").and_then(|b| b.as_f64()) {
                *current_balance = bal;
                let start = *daily_start_balance.get_or_insert(bal);
                println!("[AUTH] Balance: ${:.2} | Start: ${:.2}", bal, start);
            }
        }
        "tick" => {
            if let (Some(sym), Some(quote)) = (
                v.pointer("/tick/symbol").and_then(|s| s.as_str()),
                v.pointer("/tick/quote").and_then(|q| q.as_f64()),
            ) {
                if let Some(detector) = detectors.get_mut(sym) {
                    let sig = detector.on_tick(
                        quote,
                        *current_balance,
                        daily_start_balance.unwrap_or(*current_balance),
                    );
                    if sig.action != SignalAction::Hold {
                        let msg = format!(
                            "<b>[SIGNAL] {}</b>\nAction: <code>{:?}</code>\nStake: <b>${:.2}</b> | Z: <code>{:.2}</code> | Conf: <code>{:.0}%</code>\n{}",
                            sig.symbol,
                            sig.action,
                            sig.stake_usd,
                            sig.z_score,
                            sig.confidence * 100.0,
                            sig.reason
                        );
                        println!(
                            "[SIGNAL] {} | {:?} | stake=${:.2} | z={:.2} | conf={:.2} | {}",
                            sig.symbol,
                            sig.action,
                            sig.stake_usd,
                            sig.z_score,
                            sig.confidence,
                            sig.reason
                        );
                        if let Some(notifier) = tg {
                            notifier.send_async(msg);
                        }
                    }
                }
            }
        }
        "ping" => {}
        "error" => eprintln!("[DERIV ERROR] {:?}", v.get("error")),
        _ => {}
    }
}
