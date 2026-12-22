use std::collections::VecDeque;

pub struct FxMomentumMonitor {
    pub symbol: String,
    window: usize,
    prices: VecDeque<f64>,
    cooldown: u64,
}

impl FxMomentumMonitor {
    pub fn new(symbol: &str, window: usize) -> Self {
        Self {
            symbol: symbol.to_string(),
            window,
            prices: VecDeque::with_capacity(window + 1),
            cooldown: 0,
        }
    }

    /// Returns Some(("MULTUP" | "MULTDOWN", z_score, price)) when a sharp breakout occurs.
    pub fn on_tick(&mut self, price: f64) -> Option<(&'static str, f64, f64)> {
        if self.prices.len() >= self.window + 1 {
            self.prices.pop_front();
        }
        self.prices.push_back(price);

        if self.prices.len() < self.window {
            return None;
        }
        if self.cooldown > 0 {
            self.cooldown -= 1;
            return None;
        }

        let deltas: Vec<f64> = self.prices.iter().zip(self.prices.iter().skip(1))
            .map(|(a, b)| b - a)
            .collect();
        let last = *deltas.last()?;
        let n = deltas.len() as f64;
        let mean = deltas.iter().sum::<f64>() / n;
        let var = deltas.iter().map(|d| (d - mean).powi(2)).sum::<f64>() / n;
        let std_dev = var.sqrt();
        if std_dev < 1e-9 {
            return None;
        }

        let z = (last - mean) / std_dev;
        if z.abs() >= 3.0 {
            self.cooldown = 60; // avoid rapid-fire signals
            let dir = if z > 0.0 { "MULTUP" } else { "MULTDOWN" };
            return Some((dir, z, price));
        }
        None
    }
}
