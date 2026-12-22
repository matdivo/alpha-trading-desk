mod telegram;

use alpha_core::{CrashBoomConfig, CrashBoomDetector, SignalAction};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::time::Duration;
use telegram::TelegramNotifier;
use tokio::time::{interval, sleep};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};

const DERIV_PUBLIC_WS: &str = "wss://api.derivws.com/trading/v1/options/ws/public";

#[tokio::main]
async fn main() {
    let initial_balance: f64 = env::var("VIRTUAL_BALANCE")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1000.0);

    let tg = TelegramNotifier::from_env();
    if tg.is_some() {
        println!("[TELEGRAM] Alert bridge active.");
    } else {
        println!("[TELEGRAM] Disabled (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to enable).");
    }

    let mut daily_start_balance: Option<f64> = Some(initial_balance);
    let mut current_balance: f64 = initial_balance;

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
        println!("[ENGINE] Connecting to {} ...", DERIV_PUBLIC_WS);

        let mut request = match DERIV_PUBLIC_WS.into_client_request() {
            Ok(req) => req,
            Err(e) => {
                eprintln!("[ENGINE] Invalid WS request: {}", e);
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
                println!("[ENGINE] Connected to Deriv Public WS.");
                backoff_secs = 5;

                if let Some(ref notifier) = tg {
                    notifier.send_async(
                        "<b>[ALPHA DESK v3]</b> Connected to <code>api.derivws.com</code> public feed (BOOM1000 / CRASH1000).".to_string()
                    );
                }

                let (mut write, mut read) = ws_stream.split();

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
            Err(e) => {
                eprintln!("[ENGINE] Connect error: {} (retrying in {}s)", e, backoff_secs);
            }
        }

        sleep(Duration::from_secs(backoff_secs)).await;
        backoff_secs = (backoff_secs * 2).min(60);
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
        _ => println!("[MSG: {}] {}", msg_type, v),
    }
}
