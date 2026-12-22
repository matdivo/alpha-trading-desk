use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::thread;
use tiny_http::{Header, Response, Server};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TradeRecord {
    pub timestamp: String,
    pub symbol: String,
    pub side: String,
    pub entry_price: f64,
    pub exit_price: Option<f64>,
    pub stake: f64,
    pub pnl: Option<f64>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanLog {
    pub timestamp: String,
    pub symbol: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DashboardState {
    pub mode: String,
    pub strategy: String,
    pub multiplier: u32,
    pub balance: f64,
    pub start_balance: f64,
    pub total_pnl: f64,
    pub wins: u32,
    pub losses: u32,
    pub prices: HashMap<String, f64>,
    pub open_positions: HashMap<String, String>,
    pub trades: VecDeque<TradeRecord>,
    pub scans: VecDeque<ScanLog>,
}

impl DashboardState {
    pub fn new(mode: &str, multiplier: u32, start_balance: f64) -> Self {
        Self {
            mode: mode.to_string(),
            strategy: "SPIKE_CATCH".to_string(),
            multiplier,
            balance: start_balance,
            start_balance,
            total_pnl: 0.0,
            wins: 0,
            losses: 0,
            prices: HashMap::new(),
            open_positions: HashMap::new(),
            trades: VecDeque::with_capacity(100),
            scans: VecDeque::with_capacity(50),
        }
    }

    pub fn push_scan(&mut self, symbol: &str, message: &str) {
        if self.scans.len() >= 40 {
            self.scans.pop_back();
        }
        self.scans.push_front(ScanLog {
            timestamp: chrono_now(),
            symbol: symbol.to_string(),
            message: message.to_string(),
        });
    }

    pub fn push_trade(&mut self, rec: TradeRecord) {
        if self.trades.len() >= 100 {
            self.trades.pop_back();
        }
        self.trades.push_front(rec);
    }
}

fn chrono_now() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let h = (secs / 3600) % 24;
    let m = (secs / 60) % 60;
    let s = secs % 60;
    format!("{:02}:{:02}:{:02} UTC", h, m, s)
}

pub fn spawn_dashboard_server(state: Arc<Mutex<DashboardState>>, port: u16) {
    thread::spawn(move || {
        let addr = format!("0.0.0.0:{}", port);
        let server = match Server::http(&addr) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[DASHBOARD] Failed to bind {}: {}", addr, e);
                return;
            }
        };
        println!("[DASHBOARD] Live UI running at http://localhost:{}", port);

        for request in server.incoming_requests() {
            let url = request.url().to_string();
            if url == "/api/state" {
                let json = {
                    let s = state.lock().unwrap();
                    serde_json::to_string(&*s).unwrap_or_else(|_| "{}".to_string())
                };
                let header = Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap();
                let _ = request.respond(Response::from_string(json).with_header(header));
            } else {
                let header = Header::from_bytes(&b"Content-Type"[..], &b"text/html; charset=utf-8"[..]).unwrap();
                let _ = request.respond(Response::from_string(DASHBOARD_HTML).with_header(header));
            }
        }
    });
}

const DASHBOARD_HTML: &str = r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>ALPHA DESK v3 — Live Terminal</title>
<style>
  :root { --bg:#0b0f17; --card:#111827; --border:#1f2937; --text:#e5e7eb; --muted:#9ca3af; --green:#10b981; --red:#ef4444; --orange:#f97316; }
  * { box-sizing:border-box; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
  body { margin:0; background:var(--bg); color:var(--text); padding:16px; }
  h1 { font-size:18px; margin:0 0 12px; display:flex; align-items:center; gap:10px; }
  .badge { font-size:11px; padding:3px 8px; border-radius:4px; background:#1e293b; color:var(--orange); border:1px solid var(--orange); }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:16px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:14px; }
  .label { font-size:11px; color:var(--muted); text-transform:uppercase; }
  .val { font-size:20px; font-weight:700; margin-top:4px; }
  .pos { color:var(--green); } .neg { color:var(--red); }
  .row { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
  @media (max-width:800px){ .row{ grid-template-columns:1fr; } }
  table { width:100%; border-collapse:collapse; font-size:12px; }
  th, td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--border); }
  th { color:var(--muted); font-weight:600; }
  .scroll { max-height:280px; overflow-y:auto; }
</style>
</head>
<body>
  <h1>ALPHA DESK v3 <span class="badge" id="mode">LOADING</span></h1>
  <div class="grid">
    <div class="card"><div class="label">Balance</div><div class="val" id="balance">$0.00</div></div>
    <div class="card"><div class="label">Net P&L</div><div class="val" id="pnl">$0.00</div></div>
    <div class="card"><div class="label">Win Rate</div><div class="val" id="wr">0.0%</div></div>
    <div class="card"><div class="label">Open Positions</div><div class="val" id="open">0</div></div>
    <div class="card"><div class="label">Multiplier</div><div class="val" id="mult">50x</div></div>
  </div>

  <div class="card" style="margin-bottom:12px;">
    <div class="label" style="margin-bottom:8px;">Live Market Feed (Deriv WS)</div>
    <div id="prices" style="display:flex; flex-wrap:wrap; gap:16px; font-size:13px;"></div>
  </div>

  <div class="row">
    <div class="card">
      <div class="label" style="margin-bottom:8px;">Trade Ledger</div>
      <div class="scroll">
        <table>
          <thead><tr><th>Time</th><th>Symbol</th><th>Side</th><th>Stake</th><th>P&L</th><th>Status</th></tr></thead>
          <tbody id="trades"></tbody>
        </table>
      </div>
    </div>
    <div class="card">
      <div class="label" style="margin-bottom:8px;">Live Scan & Signal Feed</div>
      <div class="scroll">
        <table>
          <thead><tr><th>Time</th><th>Symbol</th><th>Event</th></tr></thead>
          <tbody id="scans"></tbody>
        </table>
      </div>
    </div>
  </div>

<script>
async function refresh() {
  try {
    const r = await fetch('/api/state');
    const d = await r.json();
    document.getElementById('mode').textContent = d.mode + ' | ' + d.strategy;
    document.getElementById('balance').textContent = '$' + d.balance.toFixed(2);
    const pnlEl = document.getElementById('pnl');
    pnlEl.textContent = (d.total_pnl >= 0 ? '+$' : '-$') + Math.abs(d.total_pnl).toFixed(2);
    pnlEl.className = 'val ' + (d.total_pnl >= 0 ? 'pos' : 'neg');
    const total = d.wins + d.losses;
    document.getElementById('wr').textContent = total ? ((d.wins/total)*100).toFixed(1) + '% (' + d.wins + '/' + d.losses + ')' : '0.0%';
    document.getElementById('open').textContent = Object.keys(d.open_positions).length;
    document.getElementById('mult').textContent = d.multiplier + 'x';

    const pEl = document.getElementById('prices');
    pEl.innerHTML = Object.entries(d.prices).sort().map(([k,v]) =>
      `<div><span style="color:#9ca3af">${k}:</span> <strong>${v.toFixed(k.startsWith('frx')?5:4)}</strong></div>`
    ).join('');

    document.getElementById('trades').innerHTML = d.trades.map(t => {
      const p = t.pnl == null ? '-' : ((t.pnl>=0?'+$':'-$')+Math.abs(t.pnl).toFixed(2));
      const cls = t.pnl == null ? '' : (t.pnl>=0?'pos':'neg');
      return `<tr><td>${t.timestamp}</td><td>${t.symbol}</td><td>${t.side}</td><td>$${t.stake.toFixed(2)}</td><td class="${cls}">${p}</td><td>${t.status}</td></tr>`;
    }).join('');

    document.getElementById('scans').innerHTML = d.scans.map(s =>
      `<tr><td>${s.timestamp}</td><td>${s.symbol}</td><td>${s.message}</td></tr>`
    ).join('');
  } catch (e) {}
}
refresh();
setInterval(refresh, 1000);
</script>
</body>
</html>"#;
