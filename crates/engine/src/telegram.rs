use reqwest::Client;
use serde_json::json;

#[derive(Clone)]
pub struct TelegramNotifier {
    client: Client,
    bot_token: String,
    chat_id: String,
}

impl TelegramNotifier {
    pub fn from_env() -> Option<Self> {
        let bot_token = std::env::var("TELEGRAM_BOT_TOKEN").ok()?;
        let chat_id = std::env::var("TELEGRAM_CHAT_ID").ok()?;
        if bot_token.trim().is_empty() || chat_id.trim().is_empty() {
            return None;
        }
        Some(Self {
            client: Client::new(),
            bot_token,
            chat_id,
        })
    }

    pub fn send_async(&self, text: String) {
        let client = self.client.clone();
        let url = format!(
            "https://api.telegram.org/bot{}/sendMessage",
            self.bot_token
        );
        let chat_id = self.chat_id.clone();

        tokio::spawn(async move {
            let body = json!({
                "chat_id": chat_id,
                "text": text,
                "parse_mode": "HTML"
            });

            if let Err(e) = client.post(&url).json(&body).send().await {
                eprintln!("[TELEGRAM ERROR] {}", e);
            }
        });
    }
}
