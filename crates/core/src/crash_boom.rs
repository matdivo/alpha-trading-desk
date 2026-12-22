use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum IndexDirection {
    Crash,
    Boom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SignalAction {
    Hold,
    EnterSpikeCatch,
    EnterDriftRide,
    EmergencyExit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Signal {
    pub symbol: String,
    pub action: SignalAction,
    pub confidence: f64,
    pub stake_usd: f64,
    pub z_score: f64,
    pub ticks_since_spike: u64,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct CrashBoomConfig {
    pub symbol: String,
    pub direction: IndexDirection,
    pub window_size: usize,
    pub spike_z_threshold: f64,
    pub min_ticks_overdue: u64,     // wait until spike is overdue before catching
    pub max_hold_ticks: u64,        // time-stop to cut bleed if no spike arrives
    pub risk_pct: f64,              // compounds with live balance (e.g. 0.01 = 1%)
    pub max_stake_usd: f64,         // hard dollar ceiling
    pub max_daily_dd_pct: f64,      // daily circuit breaker
    pub base_cooldown_ticks: u64,   // pause after every closed trade
}

impl CrashBoomConfig {
    pub fn boom_1000_default() -> Self {
        Self {
            symbol: "BOOM1000".to_string(),
            direction: IndexDirection::Boom,
            window_size: 120,
            spike_z_threshold: 3.5,
            min_ticks_overdue: 180,
            max_hold_ticks: 60,
            risk_pct: 0.01,
            max_stake_usd: 25.0,
            max_daily_dd_pct: 3.0,
            base_cooldown_ticks: 45,
        }
    }

    pub fn crash_1000_default() -> Self {
        Self {
            symbol: "CRASH1000".to_string(),
            direction: IndexDirection::Crash,
            window_size: 120,
            spike_z_threshold: 3.5,
            min_ticks_overdue: 180,
            max_hold_ticks: 60,
            risk_pct: 0.01,
            max_stake_usd: 25.0,
            max_daily_dd_pct: 3.0,
            base_cooldown_ticks: 45,
        }
    }
}

pub struct CrashBoomDetector {
    pub cfg: CrashBoomConfig,
    prices: VecDeque<f64>,
    deltas: VecDeque<f64>,
    ticks_since_spike: u64,
    consecutive_losses: u32,
    cooldown_ticks: u64,
    in_position: bool,
    position_entry_price: f64,
    position_ticks: u64,
}

impl CrashBoomDetector {
    pub fn new(cfg: CrashBoomConfig) -> Self {
        Self {
            prices: VecDeque::with_capacity(cfg.window_size + 1),
            deltas: VecDeque::with_capacity(cfg.window_size),
            ticks_since_spike: 0,
            consecutive_losses: 0,
            cooldown_ticks: 0,
            in_position: false,
            position_entry_price: 0.0,
            position_ticks: 0,
            cfg,
        }
    }

    pub fn on_tick(&mut self, price: f64, equity: f64, daily_start_equity: f64) -> Signal {
        if let Some(&prev) = self.prices.back() {
            let delta = price - prev;
            if self.deltas.len() >= self.cfg.window_size {
                self.deltas.pop_front();
            }
            self.deltas.push_back(delta);
        }

        if self.prices.len() >= self.cfg.window_size + 1 {
            self.prices.pop_front();
        }
        self.prices.push_back(price);

        if self.deltas.len() < 40 {
            return self.hold(0.0, "Warming up rolling window");
        }

        let dd_pct = if daily_start_equity > 0.0 {
            ((daily_start_equity - equity) / daily_start_equity) * 100.0
        } else {
            0.0
        };
        if dd_pct >= self.cfg.max_daily_dd_pct {
            if self.in_position {
                self.in_position = false;
                self.cooldown_ticks = self.cfg.base_cooldown_ticks * 5;
                return self.make_signal(
                    SignalAction::EmergencyExit,
                    1.0,
                    0.0,
                    0.0,
                    &format!("Circuit breaker hit ({:.2}% DD)", dd_pct),
                );
            }
            return self.hold(0.0, &format!("Locked: daily DD {:.2}%", dd_pct));
        }

        let delta = *self.deltas.back().unwrap_or(&0.0);
        let (mean, std_dev) = self.delta_stats();
        let z_score = if std_dev > 1e-9 {
            (delta - mean) / std_dev
        } else {
            0.0
        };

        let is_spike = match self.cfg.direction {
            IndexDirection::Boom => z_score >= self.cfg.spike_z_threshold,
            IndexDirection::Crash => z_score <= -self.cfg.spike_z_threshold,
        };

        if is_spike {
            self.ticks_since_spike = 0;
            // SPIKE HIT: If we are in a SpikeCatch position, BANK THE PROFIT immediately!
            if self.in_position {
                self.in_position = false;
                self.position_ticks = 0;
                self.consecutive_losses = 0;
                self.cooldown_ticks = self.cfg.base_cooldown_ticks;
                return self.make_signal(
                    SignalAction::EmergencyExit,
                    0.99,
                    0.0,
                    z_score,
                    "SPIKE CAUGHT! Taking profit immediately.",
                );
            }
            return self.hold(z_score, "Spike passed; resetting overdue counter");
        } else {
            self.ticks_since_spike += 1;
        }

        if self.cooldown_ticks > 0 {
            self.cooldown_ticks -= 1;
            return self.hold(z_score, "Cooldown active");
        }

        if self.in_position {
            self.position_ticks += 1;
            if self.position_ticks >= self.cfg.max_hold_ticks {
                self.in_position = false;
                self.position_ticks = 0;
                self.consecutive_losses += 1;
                self.cooldown_ticks = self.cfg.base_cooldown_ticks * (self.consecutive_losses as u64).min(3);
                return self.make_signal(
                    SignalAction::EmergencyExit,
                    0.80,
                    0.0,
                    z_score,
                    "Time-stop reached with no spike; cutting bleed small.",
                );
            }
            return self.hold(z_score, "Waiting for spike inside window");
        }

        // Enter ONLY when a spike is overdue
        if self.ticks_since_spike >= self.cfg.min_ticks_overdue {
            let stake = (equity * self.cfg.risk_pct)
                .min(self.cfg.max_stake_usd)
                .max(1.0);
            let conf = ((self.ticks_since_spike as f64 / 500.0).min(0.45) + 0.45).clamp(0.45, 0.90);
            self.in_position = true;
            self.position_entry_price = price;
            self.position_ticks = 0;

            return self.make_signal(
                SignalAction::EnterSpikeCatch,
                conf,
                stake,
                z_score,
                &format!("Overdue spike setup ({} ticks since last spike)", self.ticks_since_spike),
            );
        }

        self.hold(z_score, "Waiting for overdue spike window")
    }

    fn delta_stats(&self) -> (f64, f64) {
        let n = self.deltas.len() as f64;
        let mean = self.deltas.iter().sum::<f64>() / n;
        let var = self.deltas.iter().map(|d| (d - mean).powi(2)).sum::<f64>() / n;
        (mean, var.sqrt())
    }

    fn hold(&self, z_score: f64, reason: &str) -> Signal {
        self.make_signal(SignalAction::Hold, 0.0, 0.0, z_score, reason)
    }

    fn make_signal(
        &self,
        action: SignalAction,
        confidence: f64,
        stake_usd: f64,
        z_score: f64,
        reason: &str,
    ) -> Signal {
        Signal {
            symbol: self.cfg.symbol.clone(),
            action,
            confidence,
            stake_usd,
            z_score,
            ticks_since_spike: self.ticks_since_spike,
            reason: reason.to_string(),
        }
    }
}
