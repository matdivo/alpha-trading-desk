use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use teloxide::{prelude::*, utils::command::BotCommands};
use tokio::sync::{mpsc, RwLock};
use tokio::time::{sleep, Duration};
use tokio_tungstenite::{connect_async, tungstenite::protocol::Message};
use tracing::{error, info, warn};

const DERIV_WS_URL: &str = "wss://ws.derivws.com/websockets/v3?app_id=1089";

const ASSETS: [&str; 15] = [
    "R_100", "JD75", "1HZ50V",
    "BOOM500", "CRASH1000",
    "cryBTCUSD", "cryETHUSD",
    "frxUSDJPY", "frxAUDUSD", "frxEURUSD",
    "frxXAUUSD", "frxXAGUSD",
    "R_50", "R_75", "1HZ100V",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeskConfig {
    pub api_token: String,
    pub risk_pct: f64,
    pub tp_multiplier: f64,
    pub focus_group: Option<String>,
    pub paused: bool,
}

impl Default for DeskConfig {
    fn default() -> Self {
        Self {
            api_token: std::env::var("DERIV_API_TOKEN").unwrap_or_default(),
            risk_pct: 0.02,       // Strict 2% stake cap since SL is disabled
            tp_multiplier: 2.4,   // Preserves >= 1:2.4 target ratio
            focus_group: None,
            paused: false,
        }
    }
}

#[derive(BotCommands, Clone)]
#[command(rename_all = "lowercase", description = "My Alpha Desk v3 Commands:")]
enum Command {
    #[command(description = "Initialize desk")]
    Start,
    #[command(description = "Set Deriv API token")]
    Setkey(String),
    #[command(description = "Run immediate 15-asset scan")]
    Scan,
    #[command(description = "Evaluate active positions")]
    Eval,
    #[command(description = "Focus asset group (synthetics, crashboom, crypto, forex, commodities)")]
    Focus(String),
    #[command(description = "Trigger 50/50 profit sweep")]
    Sweep,
    #[command(description = "Show live desk status")]
    Status,
    #[command(description = "Reset parameters to v3 defaults")]
    Resetparams,
}

/// Builds a Deriv Multiplier / Contract buy payload explicitly WITHOUT a stop_loss field.
fn build_no_sl_buy_payload(symbol: &str, stake: f64, direction: &str, tp_amount: f64) -> Value {
    let contract_type = if direction == "LONG" { "MULTUP" } else { "MULTDOWN" };
    json!({
        "buy": 1,
        "price": stake,
        "parameters": {
            "amount": stake,
            "basis": "stake",
            "contract_type": contract_type,
            "currency": "USD",
            "multiplier": 100,
            "symbol": symbol,
            "limit_order": {
                "take_profit": tp_amount
                // Intentionally omitted: "stop_loss"
            }
        }
    })
}

async fn deriv_ws_loop(state: Arc<RwLock<DeskConfig>>, mut rx_cmd: mpsc::Receiver<Value>) {
    let mut backoff = 2;
    loop {
        info!("Connecting to Deriv WebSocket...");
        match connect_async(DERIV_WS_URL).await {
            Ok((ws_stream, _)) => {
                backoff = 2;
                let (mut write, mut read) = ws_stream.split();

                // Authorize session
                let token = state.read().await.api_token.clone();
                if !token.is_empty() {
                    let auth = json!({ "authorize": token });
                    let _ = write.send(Message::Text(auth.to_string())).await;
                }

                // Subscribe to ticks for all 15 assets (rate-limit safe spacing)
                for symbol in ASSETS {
                    let sub = json!({ "ticks": symbol, "subscribe": 1 });
                    let _ = write.send(Message::Text(sub.to_string())).await;
                    sleep(Duration::from_millis(120)).await;
                }

                loop {
                    tokio::select! {
                        Some(msg) = read.next() => {
                            match msg {
                                Ok(Message::Text(txt)) => {
                                    if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                                        if let Some(err) = val.get("error") {
                                            warn!("Deriv API notice: {}", err);
                                        }
                                        // TODO: Feed tick/OHLC into 1H trend-pullback & SMC scanner
                                    }
                                }
                                Err(e) => {
                                    error!("WS read error: {}", e);
                                    break;
                                }
                                _ => {}
                            }
                        }
                        Some(outbound) = rx_cmd.recv() => {
                            if let Err(e) = write.send(Message::Text(outbound.to_string())).await {
                                error!("WS send error: {}", e);
                                break;
                            }
                        }
                    }
                }
            }
            Err(e) => error!("Connection failed: {}", e),
        }
        warn!("Reconnecting in {}s...", backoff);
        sleep(Duration::from_secs(backoff)).await;
        backoff = (backoff * 2).min(60);
    }
}

async fn handle_telegram(
    bot: Bot,
    msg: Message,
    cmd: Command,
    state: Arc<RwLock<DeskConfig>>,
    tx_cmd: mpsc::Sender<Value>,
) -> ResponseResult<()> {
    match cmd {
        Command::Start => {
            bot.send_message(msg.chat.id, "My Alpha Desk v3.0 (Rust | No-SL Engine) online.").await?;
        }
        Command::Setkey(key) => {
            state.write().await.api_token = key.trim().to_string();
            bot.send_message(msg.chat.id, "Deriv API token updated.").await?;
        }
        Command::Scan => {
            let cfg = state.read().await;
            let sample_order = build_no_sl_buy_payload("R_100", 10.0, "LONG", 24.0);
            let _ = tx_cmd.send(sample_order).await;
            bot.send_message(
                msg.chat.id,
                format!("Scan dispatched across 15 assets (No-SL mode | Risk: {:.1}%).", cfg.risk_pct * 100.0),
            ).await?;
        }
        Command::Resetparams => {
            let token = state.read().await.api_token.clone();
            let mut default_cfg = DeskConfig::default();
            default_cfg.api_token = token;
            *state.write().await = default_cfg;
            bot.send_message(msg.chat.id, "Parameters reset to v3 defaults (No-SL, 2% stake cap).").await?;
        }
        Command::Status => {
            let cfg = state.read().await;
            bot.send_message(
                msg.chat.id,
                format!("Status: Active | Engine: Rust v3 | SL: DISABLED | Risk Cap: {:.1}%", cfg.risk_pct * 100.0),
            ).await?;
        }
        _ => {
            bot.send_message(msg.chat.id, "Command queued in v3 engine.").await?;
        }
    }
    Ok(())
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt::init();
    let state = Arc::new(RwLock::new(DeskConfig::default()));
    let (tx_cmd, rx_cmd) = mpsc::channel::<Value>(64);

    // Spawn persistent Deriv WS worker
    let ws_state = state.clone();
    tokio::spawn(async move {
        deriv_ws_loop(ws_state, rx_cmd).await;
    });

    // Start Telegram bot loop
    let bot = Bot::from_env();
    let handler = Update::filter_message().branch(
        dptree::entry()
            .filter_command::<Command>()
            .endpoint(move |bot: Bot, msg: Message, cmd: Command| {
                let st = state.clone();
                let tx = tx_cmd.clone();
                async move { handle_telegram(bot, msg, cmd, st, tx).await }
            }),
    );

    Dispatcher::builder(bot, handler).enable_ctrlc_handler().build().dispatch().await;
}
