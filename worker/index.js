const DEFAULT_PARAMS = {
  risk_pct: '16.44',
  max_open_trades: '8',
  max_total_exposure_pct: '44.44',
  max_daily_loss_pct: '7.50',
  early_cut_loss_pct: '45',
  breakeven_lock_rr: '1.0',
  profit_harvest_rr: '1.8',
  min_rr: '1.6',
  min_confidence: '44',
  sweep_ratio: '0.50',
  auto_execute: 'true',
  gemini_model: 'gemini-3.5-flash-lite',
  ema_fast: '44',
  ema_slow: '200',
  rsi_long_max: '42',
  rsi_short_min: '58',
  min_adx: '16',
  deriv_multiplier: '100',
  deriv_contract_mode: 'hybrid',
  deriv_fallback_focus: 'true',
  extensive_scan: 'true',
  cooldown_hours: '4',
};

const DERIV_PUBLIC_ENDPOINTS = [
  'https://api-core.deriv.com/options/v1/ws/public',
  'https://api.derivws.com/trading/v1/options/ws/public',
];

// 24/7 Pillars: Synthetics + Crash/Boom + Step + Crypto (24 symbols)
const DERIV_247_SYMBOLS = [
  'R_10', 'R_25', 'R_50', 'R_75', 'R_100',
  '1HZ10V', '1HZ25V', '1HZ50V', '1HZ75V', '1HZ100V',
  'JD10', 'JD25', 'JD50', 'JD75', 'JD100', 'stpRNG',
  'BOOM300N', 'BOOM500', 'BOOM1000',
  'CRASH300N', 'CRASH500', 'CRASH1000',
  'cryBTCUSD', 'cryETHUSD',
];

// 24/7 15M Intraday High-Velocity Basket (10 symbols)
const DERIV_INTRADAY_15M_SYMBOLS = [
  'R_75', 'R_100', '1HZ75V', '1HZ100V',
  'JD50', 'JD75', 'BOOM500', 'CRASH500',
  'cryBTCUSD', 'cryETHUSD',
];

// Weekday Pillars: Forex + Precious Metals + Global Stock Indices (20 symbols)
const DERIV_WEEKDAY_SYMBOLS = [
  'frxEURUSD', 'frxGBPUSD', 'frxUSDJPY', 'frxAUDUSD', 'frxUSDCAD',
  'frxUSDCHF', 'frxNZDUSD', 'frxEURJPY', 'frxGBPJPY', 'frxEURGBP',
  'frxXAUUSD', 'frxXAGUSD', 'frxXPTUSD', 'frxXPDUSD',
  'OTC_SPC', 'OTC_NDX', 'OTC_DJI', 'OTC_FTSE', 'OTC_GDAXI', 'OTC_N225',
];

const QUANT_AUDITOR_SYSTEM = [
  'You are an institutional quantitative risk auditor for Deriv 6-pillar markets (Synthetics, Crash/Boom, Crypto, Forex, Commodities, Stock Indices).',
  'The deterministic quant engine has ALREADY verified macro trend alignment and EMA-50 slope:',
  '- LONG (Bullish Pullback): last_close > ema_slow, ema_fast >= ema_slow, rising EMA50 slope, and RSI in the 28-48 dip-buying zone.',
  '- SHORT (Bearish Pullback): last_close < ema_slow, ema_fast <= ema_slow, falling EMA50 slope, and RSI in the 52-72 rally-selling zone.',
  'CRITICAL RULE: In a verified downtrend, RSI 52-72 is the REQUIRED bearish pullback entry zone—do NOT reject RSI 52-72 as upward momentum. In a verified uptrend, RSI 28-48 is the REQUIRED bullish pullback entry zone—do NOT reject RSI 28-48 as downward momentum.',
  'Approve clean trend-pullback setups with confidence >= 76. Veto ONLY if ADX < 19 (dead sideways chop) or RSI is at an extreme blow-off (> 76 for SHORT or < 24 for LONG). Return ONLY raw JSON.',
].join(' ');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getAssetPillar(symbol) {
  if (symbol.startsWith('cry')) return 'CRYPTO';
  if (symbol.startsWith('BOOM') || symbol.startsWith('CRASH')) return 'CRASH_BOOM';
  if (symbol.startsWith('OTC_')) return 'INDICES';
  if (symbol === 'frxXAUUSD' || symbol === 'frxXAGUSD' || symbol === 'frxXPTUSD' || symbol === 'frxXPDUSD') {
    return 'COMMODITIES';
  }
  if (symbol.startsWith('frx')) return 'FOREX';
  return 'SYNTHETICS';
}

function isWeekdayMarketsOpen() {
  const now = new Date();
  const day = now.getUTCDay(); // 0 = Sun, 6 = Sat
  const hour = now.getUTCHours();
  if (day === 6) return false;
  if (day === 5 && hour >= 21) return false;
  if (day === 0 && hour < 21) return false;
  return true;
}

function utcDateKey() {
  return new Date().toISOString().slice(0, 10);
}

function parseDurationToSeconds(durStr) {
  const m = String(durStr || '').trim().match(/^(\d+)([smhd])$/i);
  if (!m) return null;
  const val = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 's') return val;
  if (unit === 'm') return val * 60;
  if (unit === 'h') return val * 3600;
  if (unit === 'd') return val * 86400;
  return null;
}

function chooseValidOptionDuration(contractMeta, desiredSeconds) {
  const minSec = parseDurationToSeconds(contractMeta?.min_contract_duration) ?? 60;
  const maxSec = parseDurationToSeconds(contractMeta?.max_contract_duration) ?? 86400;
  const clamped = Math.min(maxSec, Math.max(minSec, desiredSeconds));

  if (clamped >= 86400 && clamped % 86400 === 0) {
    return { duration: clamped / 86400, duration_unit: 'd', label: `${clamped / 86400}d` };
  }
  if (clamped >= 3600 && clamped % 3600 === 0) {
    return { duration: clamped / 3600, duration_unit: 'h', label: `${clamped / 3600}h` };
  }
  if (clamped >= 60 && clamped % 60 === 0) {
    return { duration: Math.round(clamped / 60), duration_unit: 'm', label: `${Math.round(clamped / 60)}m` };
  }
  return { duration: Math.max(15, Math.round(clamped)), duration_unit: 's', label: `${Math.max(15, Math.round(clamped))}s` };
}

async function getJson(kv, key, fallback) {
  const raw = await kv.get(key);
  return raw ? JSON.parse(raw) : fallback;
}

async function putJson(kv, key, val) {
  await kv.put(key, JSON.stringify(val));
}

async function tgApi(token, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

function normalizeRepo(raw) {
  return String(raw || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
}

function extractJson(text) {
  const clean = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  const s = clean.indexOf('{');
  const e = clean.lastIndexOf('}');
  if (s === -1 || e === -1) throw new Error('Invalid JSON from AI');
  return JSON.parse(clean.slice(s, e + 1));
}

async function openPublicWsBatch(requestsList) {
  let lastErr = null;
  for (const url of DERIV_PUBLIC_ENDPOINTS) {
    try {
      const resp = await fetch(url, { headers: { Upgrade: 'websocket' } });
      const ws = resp.webSocket;
      if (!ws) {
        lastErr = new Error(`HTTP ${resp.status} from ${url}`);
        continue;
      }
      ws.accept();

      const results = new Array(requestsList.length).fill(null);
      const CHUNK_SIZE = 10;

      for (let offset = 0; offset < requestsList.length; offset += CHUNK_SIZE) {
        const chunk = requestsList.slice(offset, offset + CHUNK_SIZE);
        await new Promise((resolve) => {
          let pending = chunk.length;
          const timer = setTimeout(() => {
            ws.removeEventListener('message', onMsg);
            resolve();
          }, 12000);

          const onMsg = (evt) => {
            try {
              const data = JSON.parse(evt.data);
              const idx = Number(data.req_id) - 1;
              if (idx >= offset && idx < offset + chunk.length) {
                results[idx] = data;
                pending--;
                if (pending <= 0) {
                  clearTimeout(timer);
                  ws.removeEventListener('message', onMsg);
                  resolve();
                }
              }
            } catch {}
          };

          ws.addEventListener('message', onMsg);
          chunk.forEach((req, localIdx) => {
            const globalIdx = offset + localIdx;
            ws.send(JSON.stringify({ ...req, req_id: globalIdx + 1 }));
          });
        });
      }

      try { ws.close(); } catch {}
      return results;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('All Deriv public endpoints failed.');
}

async function getDerivDemoAccountId(derivToken, derivAppId, kv = null) {
  if (kv) {
    const cachedId = await kv.get('DERIV_DEMO_ACCT_ID');
    if (cachedId) return cachedId;
  }

  const authHeaders = { Authorization: `Bearer ${derivToken}` };
  if (derivAppId) authHeaders['Deriv-App-ID'] = String(derivAppId).trim();

  const acctsRes = await fetch('https://api.derivws.com/trading/v1/options/accounts', { headers: authHeaders });
  const acctsJson = await acctsRes.json();
  if (!acctsRes.ok) {
    const errMsg = acctsJson.errors?.[0]?.message || JSON.stringify(acctsJson).slice(0, 180);
    throw new Error(`Deriv Accounts API (${acctsRes.status}): ${errMsg}`);
  }

  const rawData = acctsJson.data;
  const list = Array.isArray(rawData)
    ? rawData
    : Array.isArray(rawData?.accounts)
      ? rawData.accounts
      : rawData?.account_id || rawData?.id
        ? [rawData]
        : [];

  let demoAcct = list.find(
    (a) => a.account_type === 'demo' || String(a.account_id || a.id || '').startsWith('DOT')
  );

  if (!demoAcct) {
    const createRes = await fetch('https://api.derivws.com/trading/v1/options/accounts', {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currency: 'USD', group: 'row', account_type: 'demo' }),
    });
    const createJson = await createRes.json();
    if (!createRes.ok) {
      const cErr = createJson.errors?.[0]?.message || JSON.stringify(createJson).slice(0, 180);
      throw new Error(`Auto-create Demo Account failed (${createRes.status}): ${cErr}`);
    }
    demoAcct = Array.isArray(createJson.data) ? createJson.data[0] : createJson.data;
  }

  const accountId = demoAcct?.account_id || demoAcct?.id;
  if (!accountId) throw new Error('Could not resolve Deriv Demo account_id.');
  if (kv) await kv.put('DERIV_DEMO_ACCT_ID', String(accountId));
  return String(accountId);
}

async function getDerivOtpHttpUrl(derivToken, derivAppId, kv = null) {
  const authHeaders = { Authorization: `Bearer ${derivToken}` };
  if (derivAppId) authHeaders['Deriv-App-ID'] = String(derivAppId).trim();
  const accountId = await getDerivDemoAccountId(derivToken, derivAppId, kv);

  const otpRes = await fetch(`https://api.derivws.com/trading/v1/options/accounts/${accountId}/otp`, {
    method: 'POST',
    headers: authHeaders,
  });
  const otpJson = await otpRes.json();
  if (!otpRes.ok || !otpJson.data?.url) {
    if (otpRes.status === 404 && kv) await kv.delete('DERIV_DEMO_ACCT_ID');
    const errMsg = otpJson.errors?.[0]?.message || JSON.stringify(otpJson).slice(0, 180);
    throw new Error(`Deriv OTP API (${otpRes.status}): ${errMsg}`);
  }
  return otpJson.data.url.replace(/^wss:\/\//i, 'https://');
}

async function runDerivOtpSession(derivToken, derivAppId, kvOrCb, maybeCb) {
  const kv = typeof kvOrCb === 'function' ? null : kvOrCb;
  const callbackFn = typeof kvOrCb === 'function' ? kvOrCb : maybeCb;

  let ws = null;
  let lastErr = null;
  const backoffs = [1500, 3500, 7000];

  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    try {
      const otpHttpUrl = await getDerivOtpHttpUrl(derivToken, derivAppId, kv);
      const resp = await fetch(otpHttpUrl, {
        headers: {
          Upgrade: 'websocket',
          'User-Agent': 'alpha-trading-desk/1.0',
        },
      });
      if (resp.webSocket) {
        ws = resp.webSocket;
        break;
      }
      lastErr = new Error(`HTTP ${resp.status} from Deriv OTP WebSocket`);
      if (resp.status === 429 && attempt < backoffs.length) {
        await sleep(backoffs[attempt]);
        continue;
      }
      throw lastErr;
    } catch (err) {
      lastErr = err;
      if (String(err.message || '').includes('429') && attempt < backoffs.length) {
        await sleep(backoffs[attempt]);
        continue;
      }
      throw err;
    }
  }

  if (!ws) throw lastErr || new Error('Failed to open Deriv OTP WebSocket.');
  ws.accept();

  const sendAndWait = (payload) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Deriv WS timeout (12s)')), 12000);
      const onMsg = (evt) => {
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        try {
          const data = JSON.parse(evt.data);
          if (data.error) reject(new Error(data.error.message || JSON.stringify(data.error)));
          else resolve(data);
        } catch (e) {
          reject(e);
        }
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify(payload));
    });

  try {
    return await callbackFn(sendAndWait);
  } finally {
    try { ws.close(); } catch {}
  }
}

function computeIndicators(candles, params) {
  const fastLen = Number(params.ema_fast || 50);
  const slowLen = Number(params.ema_slow || 200);
  const closes = candles.map((c) => Number(c.close));
  const highs = candles.map((c) => Number(c.high));
  const lows = candles.map((c) => Number(c.low));
  const n = closes.length;

  const calcEma = (arr, len) => {
    const k = 2 / (len + 1);
    const out = [arr[0]];
    for (let i = 1; i < arr.length; i++) out.push(arr[i] * k + out[i - 1] * (1 - k));
    return out;
  };

  const emaFastArr = calcEma(closes, fastLen);
  const emaSlowArr = calcEma(closes, slowLen);

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= 14; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= 14;
  avgLoss /= 14;
  for (let i = 15; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = (avgGain * 13 + g) / 14;
    avgLoss = (avgLoss * 13 + l) / 14;
  }
  const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
  const rsi14 = 100 - 100 / (1 + rs);

  const trs = [];
  const pDMs = [];
  const mDMs = [];
  for (let i = 1; i < n; i++) {
    trs.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
    const up = highs[i] - highs[i - 1];
    const dn = lows[i - 1] - lows[i];
    pDMs.push(up > dn && up > 0 ? up : 0);
    mDMs.push(dn > up && dn > 0 ? dn : 0);
  }

  let smTR = trs.slice(0, 14).reduce((a, b) => a + b, 0);
  let smPDM = pDMs.slice(0, 14).reduce((a, b) => a + b, 0);
  let smMDM = mDMs.slice(0, 14).reduce((a, b) => a + b, 0);
  const dxList = [];

  for (let i = 14; i < trs.length; i++) {
    smTR = smTR - smTR / 14 + trs[i];
    smPDM = smPDM - smPDM / 14 + pDMs[i];
    smMDM = smMDM - smMDM / 14 + mDMs[i];
    const pDI = smTR > 0 ? (smPDM / smTR) * 100 : 0;
    const mDI = smTR > 0 ? (smMDM / smTR) * 100 : 0;
    const dx = pDI + mDI > 0 ? (Math.abs(pDI - mDI) / (pDI + mDI)) * 100 : 0;
    dxList.push(dx);
  }

  const atr14 = smTR / 14;
  let adx14 = dxList.slice(0, 14).reduce((a, b) => a + b, 0) / 14;
  for (let i = 14; i < dxList.length; i++) {
    adx14 = (adx14 * 13 + dxList[i]) / 14;
  }

  return {
    last_close: Number(closes[n - 1].toFixed(5)),
    ema_fast: Number(emaFastArr[n - 1].toFixed(5)),
    ema_fast_prev5: Number(emaFastArr[Math.max(0, n - 6)].toFixed(5)),
    ema_slow: Number(emaSlowArr[n - 1].toFixed(5)),
    rsi14: Number(rsi14.toFixed(2)),
    atr14: Number(atr14.toFixed(5)),
    adx14: Number(adx14.toFixed(2)),
  };
}

function buildDeterministicLevels(snapshot, params) {
  const minRr = Math.max(2.6, Number(params.min_rr || 2.6));
  const entry = Number(snapshot.last_close);
  const atr = Number(snapshot.atr14);
  const emaFast = Number(snapshot.ema_fast);
  const emaSlow = Number(snapshot.ema_slow);
  const rsi = Number(snapshot.rsi14);

  const hasPrev = snapshot.ema_fast_prev5 !== undefined && snapshot.ema_fast_prev5 !== null;
  const slopeUp = hasPrev ? emaFast >= Number(snapshot.ema_fast_prev5) : true;
  const slopeDown = hasPrev ? emaFast <= Number(snapshot.ema_fast_prev5) : true;

  const isLong = entry > emaSlow && emaFast >= emaSlow && slopeUp && rsi <= 52;
  const isShort = entry < emaSlow && emaFast <= emaSlow && slopeDown && rsi >= 48;
  if (!isLong && !isShort) return null;

  const stopDist = atr * 1.5;
  const tpDist = stopDist * minRr;

  return isLong
    ? {
        direction: 'LONG',
        trendLabel: 'BULLISH_UPTREND_PULLBACK (last_close > ema_slow, ema_fast >= ema_slow, rising EMA50 slope)',
        entry: Number(entry.toFixed(5)),
        stopLoss: Number((entry - stopDist).toFixed(5)),
        takeProfit: Number((entry + tpDist).toFixed(5)),
        rrRatio: minRr,
      }
    : {
        direction: 'SHORT',
        trendLabel: 'BEARISH_DOWNTREND_PULLBACK (last_close < ema_slow, ema_fast <= ema_slow, falling EMA50 slope)',
        entry: Number(entry.toFixed(5)),
        stopLoss: Number((entry + stopDist).toFixed(5)),
        takeProfit: Number((entry - tpDist).toFixed(5)),
        rrRatio: minRr,
      };
}

function resolveContractEngine(snapshot, params) {
  const modeSetting = String(snapshot.contract_mode || params.deriv_contract_mode || 'hybrid').toLowerCase();
  if (modeSetting === 'options') return 'options';
  if (modeSetting === 'multiplier') return 'multiplier';
  return Number(snapshot.adx14 || 0) >= 25 ? 'multiplier' : 'options';
}

async function callGemini(geminiKey, modelName, systemPrompt, userPrompt) {
  const modelsToTry = [modelName, 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
  let lastErr = null;
  for (const m of [...new Set(modelsToTry)]) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ parts: [{ text: userPrompt }] }],
        }),
      }
    );
    const data = await res.json();
    if (res.ok) return extractJson(data.candidates?.[0]?.content?.parts?.[0]?.text || '');
    lastErr = new Error(`Gemini (${m}) HTTP ${res.status}: ${data.error?.message || JSON.stringify(data).slice(0, 180)}`);
    if (res.status !== 404) throw lastErr;
  }
  throw lastErr;
}

async function evaluateSetup(snapshot, params, geminiKey, riskState = {}) {
  const minConf = Number(params.min_confidence || 76);
  const geminiModel = params.gemini_model || 'gemini-3.5-flash-lite';
  const configuredRisk = Number(params.risk_pct || 1.25);
  const streak = Number(riskState.consecutiveLosses || 0);
  const effectiveRisk = streak >= 2 ? Number((configuredRisk * 0.5).toFixed(2)) : configuredRisk;

  const levels = buildDeterministicLevels(snapshot, params);
  if (!levels) {
    return {
      approved: false,
      reason: `Quant Rule Filter: Price (${snapshot.last_close}), EMA50 (${snapshot.ema_fast}), EMA200 (${snapshot.ema_slow}), and RSI (${snapshot.rsi14}) are not aligned with trend + EMA50 slope.`,
    };
  }

  const engine = resolveContractEngine(snapshot, params);
  const audit = await callGemini(
    geminiKey,
    geminiModel,
    QUANT_AUDITOR_SYSTEM,
    [
      `Verified Structure: ${levels.trendLabel}`,
      `Pillar: ${getAssetPillar(snapshot.symbol)} | Engine: ${engine.toUpperCase()}`,
      `Telemetry: ${JSON.stringify(snapshot)}`,
      `Deterministic Levels (1.5x ATR Stop, ${levels.rrRatio}x R:R): ${JSON.stringify(levels)}`,
      `Return ONLY JSON: {"approved":boolean,"confidence":number,"thesis":"2 concise sentences explaining trend alignment, RSI pullback quality, and R:R"}`,
    ].join('\n')
  );

  if (!audit.approved || Number(audit.confidence) < minConf) {
    return {
      approved: false,
      reason: `AI Risk Filter (${audit.confidence || 0}%): ${audit.thesis || 'Unfavorable structure.'}`,
    };
  }

  const throttleTag = streak >= 2 ? ` | Defensive 0.5x Risk (${effectiveRisk}%)` : '';
  return {
    approved: true,
    engine,
    direction: levels.direction,
    entry: levels.entry,
    stopLoss: levels.stopLoss,
    takeProfit: levels.takeProfit,
    riskPct: effectiveRisk,
    reasoning: `[Conf ${audit.confidence}% | R:R 1:${levels.rrRatio}${throttleTag}] ${audit.thesis}`,
  };
}

async function getCachedContractsFor(sendAndWait, symbol, kv = null) {
  const cacheKey = `SPEC_${symbol}`;
  const nowSec = Math.floor(Date.now() / 1000);
  if (kv) {
    const cached = await getJson(kv, cacheKey, null);
    if (cached && Array.isArray(cached.available) && nowSec - Number(cached.ts || 0) < 86400) {
      return cached.available;
    }
  }

  let available = [];
  try {
    const contractsRes = await sendAndWait({ contracts_for: symbol });
    available = contractsRes.contracts_for?.available || [];
  } catch {
    available = [];
  }
  if (!available.length) {
    try {
      const pubRes = await openPublicWsBatch([{ contracts_for: symbol }]);
      available = pubRes[0]?.contracts_for?.available || [];
    } catch {
      available = [];
    }
  }

  if (kv && available.length) {
    await putJson(kv, cacheKey, { ts: nowSec, available });
  }
  return available;
}

async function getCachedContractsFor(sendAndWait, symbol, kv = null) {
  const cacheKey = `SPEC_${symbol}`;
  const nowSec = Math.floor(Date.now() / 1000);
  if (kv) {
    const cached = await getJson(kv, cacheKey, null);
    if (cached && Array.isArray(cached.available) && nowSec - Number(cached.ts || 0) < 86400) {
      return cached.available;
    }
  }

  let available = [];
  try {
    const contractsRes = await sendAndWait({ contracts_for: symbol });
    available = contractsRes.contracts_for?.available || [];
  } catch {
    available = [];
  }
  if (!available.length) {
    try {
      const pubRes = await openPublicWsBatch([{ contracts_for: symbol }]);
      available = pubRes[0]?.contracts_for?.available || [];
    } catch {
      available = [];
    }
  }

  if (kv && available.length) {
    await putJson(kv, cacheKey, { ts: nowSec, available });
  }
  return available;
}

async function executeDerivEdge(derivToken, derivAppId, sig, params, kv = null) {
  return runDerivOtpSession(derivToken, derivAppId, kv, async (sendAndWait) => {
    const balRes = await sendAndWait({ balance: 1 });
    const equity = Number(balRes.balance?.balance || 0);

    await sendAndWait({ sell_expired: 1 }).catch(() => {});
    const portRes = await sendAndWait({ portfolio: 1 });
    const openContracts = portRes?.portfolio?.contracts || [];
    const maxOpen = Number(params.max_open_trades || 3);

    if (openContracts.length >= maxOpen) {
      throw new Error(`Exposure Guard: ${openContracts.length}/${maxOpen} open contracts active.`);
    }

    if (kv) {
      const riskState = await getJson(kv, 'risk_state', {});
      const today = utcDateKey();
      if (riskState.dailyDate !== today || !riskState.dailyStartEquity) {
        riskState.dailyDate = today;
        riskState.dailyStartEquity = equity;
        await putJson(kv, 'risk_state', riskState);
      } else {
        const ddPct = ((riskState.dailyStartEquity - equity) / riskState.dailyStartEquity) * 100;
        const maxDd = Number(params.max_daily_loss_pct || 7.5);
        if (ddPct >= maxDd) {
          throw new Error(`Daily Drawdown Circuit Breaker Active: -${ddPct.toFixed(2)}% >= ${maxDd}% limit.`);
        }
      }
    }

    // Enforce total portfolio exposure ceiling across all open contracts
    const currentOpenStake = openContracts.reduce((sum, c) => sum + Number(c.buy_price || 0), 0);
    const maxExposurePct = Number(params.max_total_exposure_pct || 10.5);
    const maxTotalDollars = equity * (maxExposurePct / 100.0);
    const remainingBudget = Math.max(0, maxTotalDollars - currentOpenStake);

    if (remainingBudget < 1.0) {
      throw new Error(`Portfolio Exposure Ceiling Reached: $${currentOpenStake.toFixed(2)} / $${maxTotalDollars.toFixed(2)} (${maxExposurePct}%).`);
    }

    const rawStake = equity * (sig.riskPct / 100.0);
    const stake = Number(Math.min(remainingBudget, Math.max(1.0, rawStake)).toFixed(2));
    const requestedEngine = String(sig.contractMode || params.deriv_contract_mode || 'multiplier').toLowerCase();
    const pillar = getAssetPillar(sig.symbol);

    const available = await getCachedContractsFor(sendAndWait, sig.symbol, kv);

    const desiredOptType = sig.direction === 'LONG' ? 'CALL' : 'PUT';
    const optContract =
      available.find((c) => c.contract_type === desiredOptType) ||
      available.find((c) => c.contract_type === (sig.direction === 'LONG' ? 'CALLE' : 'PUTE'));

    if (requestedEngine === 'options' && optContract) {
      const desiredSec = sig.timeframe === '15M' ? 900 : 3600;
      const durSpec = chooseValidOptionDuration(optContract, desiredSec);
      const buyRes = await sendAndWait({
        buy: 1,
        price: stake,
        parameters: {
          amount: stake,
          basis: 'stake',
          contract_type: optContract.contract_type,
          currency: 'USD',
          underlying_symbol: sig.symbol,
          duration: durSpec.duration,
          duration_unit: durSpec.duration_unit,
        },
      });
      const payout = Number(buyRes.buy?.payout || 0);
      return [
        `[DERIV ${pillar} OPTIONS] Opened ${optContract.contract_type} ${sig.symbol} (${durSpec.label})`,
        `Equity: $${equity.toFixed(2)} | Stake: $${stake} | Max Payout: $${payout.toFixed(2)} | Contract #${buyRes.buy?.contract_id}`,
      ].join('\n');
    }

    const fallbackNote =
      requestedEngine === 'options' && !optContract
        ? ' (Auto-routed to Multiplier: Options not offered on symbol)'
        : '';

    const desiredMult = Number(params.deriv_multiplier || 100);
    let mult = sig.symbol.startsWith('cry')
      ? 100
      : sig.symbol.startsWith('frxXAU') || sig.symbol.startsWith('frxXAG')
        ? 100
        : sig.symbol.startsWith('frx')
          ? 200
          : desiredMult;

    const multContract = available.find((c) => c.contract_type === 'MULTUP' || c.contract_type === 'MULTDOWN');
    if (multContract?.multiplier_range?.length) {
      const valid = multContract.multiplier_range.map(Number);
      mult = valid.reduce((prev, curr) =>
        Math.abs(curr - desiredMult) < Math.abs(prev - desiredMult) ? curr : prev
      );
    }

    const entry = Number(sig.entryPrice);
    const stopPct = entry > 0 ? Math.abs(entry - Number(sig.stopLoss)) / entry : 0.01;
    const tpPct = entry > 0 ? Math.abs(Number(sig.takeProfit) - entry) / entry : 0.026;
    const contractType = sig.direction === 'LONG' ? 'MULTUP' : 'MULTDOWN';

    const submitMultiplierBuy = async (chosenMult) => {
      const slDollars = Number(Math.min(stake * 0.95, Math.max(1.0, stake * stopPct * chosenMult)).toFixed(2));
      const tpDollars = Number(
        Math.min(stake * 10, Math.max(slDollars * Number(params.min_rr || 2.6), stake * tpPct * chosenMult)).toFixed(2)
      );
      const buyRes = await sendAndWait({
        buy: 1,
        price: stake,
        parameters: {
          amount: stake,
          basis: 'stake',
          contract_type: contractType,
          currency: 'USD',
          underlying_symbol: sig.symbol,
          multiplier: chosenMult,
          limit_order: {
            stop_loss: slDollars,
            take_profit: tpDollars,
          },
        },
      });
      return { buyRes, chosenMult, slDollars, tpDollars };
    };

    let execResult;
    try {
      execResult = await submitMultiplierBuy(mult);
    } catch (buyErr) {
      const rangeMatch = String(buyErr.message || '').match(/Accepts\s+([0-9,\s]+)/i);
      if (!rangeMatch) throw buyErr;
      const acceptedList = rangeMatch[1]
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => !Number.isNaN(n) && n > 0);
      if (!acceptedList.length) throw buyErr;

      const healedMult = acceptedList.reduce((prev, curr) =>
        Math.abs(curr - desiredMult) < Math.abs(prev - desiredMult) ? curr : prev
      );
      execResult = await submitMultiplierBuy(healedMult);
    }

    const { buyRes, chosenMult, slDollars, tpDollars } = execResult;
    return [
      `[DERIV ${pillar} MULTIPLIER] Opened ${contractType} ${sig.symbol}${fallbackNote}`,
      `Equity: $${equity.toFixed(2)} | Stake: $${stake} (x${chosenMult}) | SL: -$${slDollars} / TP: +$${tpDollars} | Contract #${buyRes.buy?.contract_id}`,
    ].join('\n');
  });
}

async function manageOpenPositions(chatId, env, notifyIfQuiet = false) {
  const token = env.TG_BOT_TOKEN;
  const kv = env.DESK_KV;
  const secrets = await getJson(kv, 'secrets', {});
  if (!secrets.DERIV_TOKEN) return;

  const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
  const earlyCutPct = Number(params.early_cut_loss_pct || 45);
  const beLockRr = Number(params.breakeven_lock_rr || 1.0);
  const harvestRr = Number(params.profit_harvest_rr || 1.8);
  const riskState = await getJson(kv, 'risk_state', { consecutiveLosses: 0, harvestedProfit: 0, lossesShortened: 0 });
  const peaks = await getJson(kv, 'contract_peaks', {});

  const actions = await runDerivOtpSession(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, kv, async (sendAndWait) => {
    await sendAndWait({ sell_expired: 1 }).catch(() => {});
    const portRes = await sendAndWait({ portfolio: 1 });
    const contracts = portRes?.portfolio?.contracts || [];
    const activeIds = new Set(contracts.map((c) => String(c.contract_id)));
    for (const k of Object.keys(peaks)) {
      if (!activeIds.has(k)) delete peaks[k];
    }

    const logs = [];
    const nowSec = Math.floor(Date.now() / 1000);

    for (const c of contracts) {
      const cType = String(c.contract_type || '');
      if (!cType.startsWith('MULT')) continue;

      const cid = Number(c.contract_id);
      const cidKey = String(cid);
      const pocRes = await sendAndWait({ proposal_open_contract: 1, contract_id: cid });
      const poc = pocRes?.proposal_open_contract;
      if (!poc || poc.is_sold) continue;

      const buyPrice = Number(poc.buy_price || 0);
      const profit = Number(poc.profit || 0);
      const slDollar = Number(poc.limit_order?.stop_loss?.order_amount || buyPrice * 0.5);
      const ageHours = (nowSec - Number(poc.purchase_time || nowSec)) / 3600;

      const prevPeak = Number(peaks[cidKey] || 0);
      if (profit > prevPeak) peaks[cidKey] = profit;
      const peakProfit = Math.max(prevPeak, profit);

      // 1. Full Profit Harvest at >= 1.8R
      if (slDollar > 0 && profit >= slDollar * harvestRr) {
        await sendAndWait({ sell: cid, price: 0 });
        delete peaks[cidKey];
        riskState.consecutiveLosses = 0;
        riskState.harvestedProfit = Number(((riskState.harvestedProfit || 0) + profit).toFixed(2));
        logs.push(`PROFIT HARVESTED: Closed #${cid} ${poc.underlying} at +$${profit.toFixed(2)} (>= ${harvestRr}R)`);
        continue;
      }

      // 2. Breakeven + Trailing Ratchet: once peak hit >= 1.0R, never let it turn red
      if (slDollar > 0 && peakProfit >= slDollar * beLockRr && profit <= slDollar * 0.15) {
        await sendAndWait({ sell: cid, price: 0 });
        delete peaks[cidKey];
        riskState.consecutiveLosses = 0;
        riskState.harvestedProfit = Number(((riskState.harvestedProfit || 0) + Math.max(0, profit)).toFixed(2));
        logs.push(`BREAKEVEN RATCHET: Protected #${cid} ${poc.underlying} at +$${profit.toFixed(2)} after +$${peakProfit.toFixed(2)} peak`);
        continue;
      }

      // 3. Precision Loss-Shortener: cut at -45% of stake or 12h stalled underwater
      const lossPctOfStake = buyPrice > 0 && profit < 0 ? (Math.abs(profit) / buyPrice) * 100 : 0;
      if (lossPctOfStake >= earlyCutPct || (ageHours >= 12 && profit < 0)) {
        await sendAndWait({ sell: cid, price: 0 });
        delete peaks[cidKey];
        riskState.consecutiveLosses = Number(riskState.consecutiveLosses || 0) + 1;
        riskState.lossesShortened = Number(riskState.lossesShortened || 0) + 1;
        logs.push(`LOSS SHORTENED: Cut #${cid} ${poc.underlying} at -$${Math.abs(profit).toFixed(2)} (${lossPctOfStake.toFixed(0)}% of stake | ${ageHours.toFixed(1)}h)`);
      }
    }
    return logs;
  });

  await putJson(kv, 'risk_state', riskState);
  await putJson(kv, 'contract_peaks', peaks);

  if (actions.length > 0) {
    await tgApi(token, 'sendMessage', {
      chat_id: chatId,
      text: `HEDGE-FUND PRECISION POSITION REPORT:\n` + actions.join('\n'),
    });
  } else if (notifyIfQuiet) {
    await tgApi(token, 'sendMessage', {
      chat_id: chatId,
      text: `PRECISION POSITION CHECK: All open contracts healthy (Cut-Loss: -${earlyCutPct}% | BE Ratchet: +${beLockRr}R | Harvest: +${harvestRr}R).`,
    });
  }
}

async function dispatchGitHub(ghPat, rawRepo, mode, payload) {
  const ghRepo = normalizeRepo(rawRepo);
  const res = await fetch(
    `https://api.github.com/repos/${ghRepo}/actions/workflows/trade_runner.yml/dispatches`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${ghPat}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'alpha-trading-desk-worker',
      },
      body: JSON.stringify({
        ref: 'main',
        inputs: { mode, payload_json: JSON.stringify(payload || {}) },
      }),
    }
  );
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub Dispatch HTTP ${res.status} (${ghRepo}): ${errText.slice(0, 220)}`);
  }
}

async function processSignalSnapshot(snapshot, chatId, env, isAutoCron = false) {
  const token = env.TG_BOT_TOKEN;
  const kv = env.DESK_KV;
  const secrets = await getJson(kv, 'secrets', {});
  if (!secrets.GEMINI_KEY) throw new Error('Missing GEMINI_KEY.');

  const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
  const riskState = await getJson(kv, 'risk_state', { consecutiveLosses: 0 });
  const decision = await evaluateSetup(snapshot, params, secrets.GEMINI_KEY, riskState);

  if (!decision.approved) {
    if (!isAutoCron) {
      await tgApi(token, 'sendMessage', { chat_id: chatId, text: `FILTERED:\n${decision.reason}` });
    }
    return null;
  }

  const signals = await getJson(kv, 'signals', []);
  const pillar = getAssetPillar(snapshot.symbol);
  const saved = {
    id: signals.length + 1,
    assetClass: 'deriv',
    pillar,
    symbol: snapshot.symbol,
    timeframe: snapshot.timeframe || '1H',
    contractMode: decision.engine,
    direction: decision.direction,
    entryPrice: decision.entry,
    stopLoss: decision.stopLoss,
    takeProfit: decision.takeProfit,
    riskPct: decision.riskPct,
    reasoning: decision.reasoning,
    status: params.auto_execute === 'true' ? 'executing' : 'pending',
    createdAt: Math.floor(Date.now() / 1000),
  };
  signals.push(saved);
  await putJson(kv, 'signals', signals);

  if (params.auto_execute === 'true' && secrets.DERIV_TOKEN) {
    try {
      const execReport = await executeDerivEdge(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, saved, params, kv);
      saved.status = 'executed';
      saved.execReport = execReport;
      await putJson(kv, 'signals', signals);
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: `AUTO-EXECUTED #${saved.id}:\n${execReport}\n\n${saved.reasoning}`,
      });
    } catch (execErr) {
      saved.status = 'blocked';
      saved.execReport = execErr.message;
      await putJson(kv, 'signals', signals);
      if (!isAutoCron) {
        await tgApi(token, 'sendMessage', {
          chat_id: chatId,
          text: `SIGNAL #${saved.id} HELD (${saved.symbol}): ${execErr.message}`,
        });
      }
    }
    return saved;
  }

  await tgApi(token, 'sendMessage', {
    chat_id: chatId,
    text: [
      `${isAutoCron ? 'CRON ' : ''}SIGNAL #${saved.id} APPROVED [${pillar} | ${saved.contractMode.toUpperCase()} | ${saved.timeframe}]`,
      `${saved.symbol} ${saved.direction} | Risk: ${saved.riskPct}%`,
      `Entry: ${saved.entryPrice} | SL: ${saved.stopLoss} | TP: ${saved.takeProfit}`,
      ``,
      saved.reasoning,
    ].join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: `Execute ${saved.contractMode.toUpperCase()}`, callback_data: `exec:${saved.id}` },
          { text: 'Reject', callback_data: `rej:${saved.id}` },
        ],
      ],
    },
  });
  return saved;
}

async function runDerivEdgeScan(chatId, env, silentIfEmpty = false) {
  const token = env.TG_BOT_TOKEN;
  const kv = env.DESK_KV;
  const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
  const rsiLong = Number(params.rsi_long_max || 42);
  const rsiShort = Number(params.rsi_short_min || 58);
  const minAdx = Number(params.min_adx || 22);
  const cooldownSec = Number(params.cooldown_hours || 4) * 3600;
  const extensive = String(params.extensive_scan || 'true') === 'true';
  const fallbackFocus = String(params.deriv_fallback_focus || 'true') === 'true';

  const weekdayOpen = isWeekdayMarketsOpen();
  const h1Symbols = weekdayOpen
    ? [...DERIV_247_SYMBOLS, ...DERIV_WEEKDAY_SYMBOLS]
    : [...DERIV_247_SYMBOLS];

  const scanTargets = h1Symbols.map((sym) => ({ sym, tf: '1H', gran: 3600 }));
  if (extensive) {
    for (const sym of DERIV_INTRADAY_15M_SYMBOLS) {
      scanTargets.push({ sym, tf: '15M', gran: 900 });
    }
  }

  let statusMsgId = null;
  if (!silentIfEmpty) {
    const sent = await tgApi(token, 'sendMessage', {
      chat_id: chatId,
      text: `Scanning ${scanTargets.length} Deriv feeds across ${weekdayOpen ? 'ALL 6 Pillars (Synthetics, Crash/Boom, Crypto, Forex, Commodities, Indices)' : '24/7 Weekend Pillars (Synthetics, Crash/Boom, Crypto)'}...`,
    });
    statusMsgId = sent.result?.message_id;
  }

  const candleRequests = scanTargets.map((t) => ({
    ticks_history: t.sym,
    adjust_start_time: 1,
    count: 220,
    end: 'latest',
    granularity: t.gran,
    style: 'candles',
  }));

  const responses = await openPublicWsBatch(candleRequests);
  const existingSignals = await getJson(kv, 'signals', []);
  const nowSec = Math.floor(Date.now() / 1000);

  const computedList = [];
  for (let i = 0; i < scanTargets.length; i++) {
    const { sym, tf } = scanTargets[i];
    const candles = responses[i]?.candles || [];
    if (candles.length < 200) continue;
    const ind = computeIndicators(candles, params);
    computedList.push({ sym, tf, pillar: getAssetPillar(sym), ind });
  }

  const findMatches = (longMax, shortMin, adxFloor) => {
    const out = [];
    for (const item of computedList) {
      const { sym, tf, ind } = item;
      const slopeUp = ind.ema_fast >= ind.ema_fast_prev5;
      const slopeDown = ind.ema_fast <= ind.ema_fast_prev5;

      const bullish =
        ind.last_close > ind.ema_slow &&
        ind.ema_fast >= ind.ema_slow &&
        slopeUp &&
        ind.adx14 >= adxFloor &&
        ind.rsi14 <= longMax;

      const bearish =
        ind.last_close < ind.ema_slow &&
        ind.ema_fast <= ind.ema_slow &&
        slopeDown &&
        ind.adx14 >= adxFloor &&
        ind.rsi14 >= shortMin;

      if (bullish || bearish) {
        const tagKey = `${sym}_${tf}`;
        const recentSame = existingSignals.some(
          (s) =>
            `${s.symbol}_${s.timeframe || '1H'}` === tagKey &&
            s.status !== 'rejected' &&
            nowSec - Number(s.createdAt || 0) < cooldownSec
        );
        if (!recentSame) out.push(item);
      }
    }
    return out.sort((a, b) => b.ind.adx14 - a.ind.adx14).slice(0, 3);
  };

  let matches = findMatches(rsiLong, rsiShort, minAdx);
  let usedFallback = false;

  if (matches.length === 0 && fallbackFocus) {
    matches = findMatches(Math.max(rsiLong, 48), Math.min(rsiShort, 52), Math.min(minAdx, 20));
    if (matches.length > 0) usedFallback = true;
  }

  for (const m of matches) {
    const snap = {
      asset_class: 'deriv',
      symbol: m.sym,
      timeframe: m.tf,
      ...m.ind,
    };
    if (silentIfEmpty) {
      await processSignalSnapshot(snap, chatId, env, true);
    } else {
      const enginePreview = resolveContractEngine(snap, params).toUpperCase();
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: `${usedFallback ? 'DERIV 24/7 FOCUS ' : ''}SETUP [${m.pillar} | ${enginePreview}]: ${m.sym} (${m.tf})\n/eval ${JSON.stringify(snap)}`,
      });
    }
  }

  if (!silentIfEmpty && statusMsgId) {
    const topRanked = [...computedList]
      .sort((a, b) => b.ind.adx14 - a.ind.adx14)
      .slice(0, 10)
      .map((x) => {
        const dir = x.ind.ema_fast >= x.ind.ema_slow ? 'UP' : 'DN';
        return `${x.sym} [${x.tf}]: ${dir} | RSI ${x.ind.rsi14} | ADX ${x.ind.adx14}`;
      });

    await tgApi(token, 'editMessageText', {
      chat_id: chatId,
      message_id: statusMsgId,
      text: [
        `DERIV 6-PILLAR SCAN (${computedList.length}/${scanTargets.length} feeds | Weekday FX/Indices/Metals: ${weekdayOpen ? 'OPEN' : 'WEEKEND-24/7'}):`,
        'Top Trend Strength (ADX):',
        ...topRanked,
        '',
        matches.length > 0
          ? `${matches.length} setup(s) found${usedFallback ? ' via Deriv 24/7 Focus Mode' : ''}!`
          : 'No pullback setups met thresholds right now.',
      ].join('\n'),
    });
  }
}

async function getLiveDerivStatus(chatId, env) {
  const token = env.TG_BOT_TOKEN;
  const kv = env.DESK_KV;
  const secrets = await getJson(kv, 'secrets', {});
  if (!secrets.DERIV_TOKEN) throw new Error('Missing DERIV_TOKEN.');

  const accounts = Object.values(await getJson(kv, 'accounts', {}));
  const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
  const riskState = await getJson(kv, 'risk_state', { consecutiveLosses: 0, harvestedProfit: 0, lossesShortened: 0 });
  const derivAcct = accounts.find((a) => a.assetClass === 'deriv');
  const hwm = derivAcct ? Number(derivAcct.highWaterMark) : 10000;
  const swept = derivAcct ? Number(derivAcct.totalSwept || 0) : 0;

  const statusData = await runDerivOtpSession(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, kv, async (sendAndWait) => {
    const balRes = await sendAndWait({ balance: 1 });
    await sendAndWait({ sell_expired: 1 });
    const portRes = await sendAndWait({ portfolio: 1 });
    return {
      equity: Number(balRes.balance?.balance || 0),
      currency: balRes.balance?.currency || 'USD',
      contracts: portRes?.portfolio?.contracts || [],
    };
  });

  const openLines = statusData.contracts.length
    ? statusData.contracts.map(
        (c) => `• #${c.contract_id} ${c.contract_type} ${c.underlying || c.symbol} | Buy: $${Number(c.buy_price || 0).toFixed(2)}`
      )
    : ['• No open contracts'];

  await tgApi(token, 'sendMessage', {
    chat_id: chatId,
    text: [
      `DERIV 6-PILLAR DESK STATUS`,
      `Equity: $${statusData.equity.toFixed(2)} ${statusData.currency} | HWM: $${hwm.toFixed(2)} | Swept: $${swept.toFixed(2)}`,
      `Auto-Execute: ${params.auto_execute} | Risk/Trade: ${params.risk_pct}% | Engine: ${String(params.deriv_contract_mode).toUpperCase()}`,
      `Loss-Shield: ${riskState.lossesShortened || 0} cut early | Harvested: $${Number(riskState.harvestedProfit || 0).toFixed(2)} | Loss Streak: ${riskState.consecutiveLosses || 0}`,
      `Open Positions (${statusData.contracts.length}/${params.max_open_trades}):`,
      ...openLines,
    ].join('\n'),
  });
}

async function runProfitSweepReport(chatId, env) {
  const token = env.TG_BOT_TOKEN;
  const kv = env.DESK_KV;
  const secrets = await getJson(kv, 'secrets', {});
  const accounts = Object.values(await getJson(kv, 'accounts', {}));
  const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
  const sweepRatio = Number(params.sweep_ratio || 0.5);

  if (!secrets.DERIV_TOKEN) {
    await tgApi(token, 'sendMessage', { chat_id: chatId, text: 'Add DERIV_TOKEN via /setkey DERIV_TOKEN <pat> first.' });
    return;
  }

  const eq = await runDerivOtpSession(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, kv, async (sendAndWait) => {
    const balRes = await sendAndWait({ balance: 1 });
    return Number(balRes.balance?.balance || 0);
  });

  // Reset daily equity baseline at daily sweep
  const riskState = await getJson(kv, 'risk_state', {});
  riskState.dailyDate = utcDateKey();
  riskState.dailyStartEquity = eq;
  await putJson(kv, 'risk_state', riskState);

  const derivAcct = accounts.find((a) => a.assetClass === 'deriv');
  const hwm = derivAcct ? Number(derivAcct.highWaterMark) : 10000;

  if (eq > hwm) {
    const gain = eq - hwm;
    const reserve = Number((gain * sweepRatio).toFixed(2));
    const newHwm = Number((hwm + (gain - reserve)).toFixed(2));
    await tgApi(token, 'sendMessage', {
      chat_id: chatId,
      text: [
        `50/50 PROFIT SWEEP REPORT:`,
        `[DERIV_DEMO] Equity $${eq.toFixed(2)} > HWM $${hwm.toFixed(2)}`,
        `Net Gain: +$${gain.toFixed(2)} | 50% Profit Reserve: $${reserve.toFixed(2)} | New Compounding Base: $${newHwm.toFixed(2)}`,
        `Lock ledger: /updatehwm DERIV_DEMO ${newHwm} ${reserve}`,
      ].join('\n'),
    });
  } else {
    await tgApi(token, 'sendMessage', {
      chat_id: chatId,
      text: `50/50 PROFIT SWEEP REPORT:\n[DERIV_DEMO] Equity $${eq.toFixed(2)} <= HWM $${hwm.toFixed(2)} (Daily baseline reset to $${eq.toFixed(2)})`,
    });
  }
}

async function buildDashboardPayload(env) {
  const kv = env.DESK_KV;
  const secrets = await getJson(kv, 'secrets', {});
  const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
  const accounts = Object.values(await getJson(kv, 'accounts', {}));
  const signals = await getJson(kv, 'signals', []);
  const riskState = await getJson(kv, 'risk_state', {
    consecutiveLosses: 0,
    harvestedProfit: 0,
    lossesShortened: 0,
    dailyStartEquity: null,
  });

  const derivAcct = accounts.find((a) => a.assetClass === 'deriv') || {
    accountKey: 'DERIV_DEMO',
    highWaterMark: 10000,
    totalSwept: 0,
  };

  let liveEquity = null;
  let currency = 'USD';
  let openContracts = [];
  let connectionStatus = 'Connected';

  if (secrets.DERIV_TOKEN) {
    try {
      const live = await runDerivOtpSession(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, kv, async (sendAndWait) => {
        const balRes = await sendAndWait({ balance: 1 });
        await sendAndWait({ sell_expired: 1 }).catch(() => {});
        const portRes = await sendAndWait({ portfolio: 1 });
        return {
          equity: Number(balRes.balance?.balance || 0),
          currency: balRes.balance?.currency || 'USD',
          contracts: portRes?.portfolio?.contracts || [],
        };
      });
      liveEquity = live.equity;
      currency = live.currency;
      openContracts = live.contracts;
    } catch (e) {
      connectionStatus = `Sync Note: ${e.message}`;
    }
  } else {
    connectionStatus = 'DERIV_TOKEN not configured';
  }

  return {
    generatedAt: new Date().toISOString(),
    weekdayMarketsOpen: isWeekdayMarketsOpen(),
    activeFeedsCount: isWeekdayMarketsOpen()
      ? DERIV_247_SYMBOLS.length + DERIV_WEEKDAY_SYMBOLS.length + DERIV_INTRADAY_15M_SYMBOLS.length
      : DERIV_247_SYMBOLS.length + DERIV_INTRADAY_15M_SYMBOLS.length,
    connectionStatus,
    liveEquity,
    currency,
    highWaterMark: Number(derivAcct.highWaterMark || 10000),
    totalSwept: Number(derivAcct.totalSwept || 0),
    params,
    riskState,
    openContracts,
    signals: signals.slice(-25).reverse(),
    totalSignalsCount: signals.length,
    executedCount: signals.filter((s) => s.status === 'executed').length,
  };
}

function renderDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Alpha Trading Desk — Deriv 6-Pillar Command Center</title>
  <style>
    :root {
      --bg: #090d16;
      --card: #111827;
      --card-border: #1f2937;
      --text: #f3f4f6;
      --muted: #9ca3af;
      --green: #10b981;
      --red: #ef4444;
      --amber: #f59e0b;
      --blue: #3b82f6;
      --purple: #8b5cf6;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: var(--bg); color: var(--text); padding: 16px; max-width: 1280px; margin: 0 auto; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; padding-bottom: 16px; border-bottom: 1px solid var(--card-border); margin-bottom: 20px; }
    h1 { font-size: 1.35rem; font-weight: 700; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 0.85rem; margin-top: 2px; }
    .pill { display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px; border-radius: 999px; font-size: 0.78rem; font-weight: 600; background: #1e293b; border: 1px solid #334155; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--green); }
    .dot.warn { background: var(--amber); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; margin-bottom: 20px; }
    .card { background: var(--card); border: 1px solid var(--card-border); border-radius: 12px; padding: 16px; }
    .kpi-label { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-val { font-size: 1.65rem; font-weight: 700; margin: 6px 0 4px; }
    .kpi-foot { font-size: 0.8rem; color: var(--muted); }
    .green { color: var(--green); }
    .red { color: var(--red); }
    .amber { color: var(--amber); }
    .blue { color: var(--blue); }
    .section-title { font-size: 1rem; font-weight: 600; margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center; }
    .pillars { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 10px; margin-bottom: 20px; }
    .pillar-box { background: #0f172a; border: 1px solid #1e293b; border-radius: 10px; padding: 12px; }
    .pillar-name { font-weight: 600; font-size: 0.88rem; }
    .pillar-meta { font-size: 0.76rem; color: var(--muted); margin-top: 4px; }
    .two-col { display: grid; grid-template-columns: 1.2fr 1fr; gap: 16px; margin-bottom: 20px; }
    @media (max-width: 860px) { .two-col { grid-template-columns: 1fr; } }
    table { width: 100%; border-collapse: collapse; font-size: 0.84rem; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #1f2937; }
    th { color: var(--muted); font-weight: 600; font-size: 0.75rem; text-transform: uppercase; }
    .badge { padding: 3px 8px; border-radius: 6px; font-size: 0.72rem; font-weight: 700; text-transform: uppercase; }
    .b-exec { background: rgba(16,185,129,0.15); color: var(--green); }
    .b-pend { background: rgba(59,130,246,0.15); color: var(--blue); }
    .b-rej { background: rgba(239,68,68,0.15); color: var(--red); }
    .b-blk { background: rgba(245,158,11,0.15); color: var(--amber); }
    .slider-row { margin-bottom: 12px; }
    .slider-head { display: flex; justify-content: space-between; font-size: 0.82rem; margin-bottom: 4px; }
    input[type=range] { width: 100%; accent-color: var(--blue); }
    canvas { width: 100%; height: 190px; background: #0b1120; border-radius: 8px; border: 1px solid #1e293b; }
    button.refresh { background: var(--blue); color: #fff; border: none; padding: 7px 14px; border-radius: 8px; font-weight: 600; cursor: pointer; font-size: 0.82rem; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>Alpha Trading Desk — Deriv 6-Pillar Command Center</h1>
      <div class="sub" id="syncLine">Loading live Deriv & KV telemetry...</div>
    </div>
    <div style="display:flex;gap:10px;align-items:center;">
      <span class="pill"><span class="dot" id="regimeDot"></span><span id="regimeText">Checking Regime...</span></span>
      <button class="refresh" onclick="loadStats()">Refresh Live</button>
    </div>
  </header>

  <div class="grid">
    <div class="card">
      <div class="kpi-label">Live Deriv Equity</div>
      <div class="kpi-val green" id="kpiEquity">$--</div>
      <div class="kpi-foot" id="kpiHwm">High-Water Mark: $--</div>
    </div>
    <div class="card">
      <div class="kpi-label">50/50 Swept Profit Reserve</div>
      <div class="kpi-val blue" id="kpiSwept">$--</div>
      <div class="kpi-foot" id="kpiHarvest">Harvested Early Locks: $0.00</div>
    </div>
    <div class="card">
      <div class="kpi-label">Compounding Risk & Engine</div>
      <div class="kpi-val" id="kpiRisk">--%</div>
      <div class="kpi-foot" id="kpiEngine">Auto-Execute: -- | Engine: --</div>
    </div>
    <div class="card">
      <div class="kpi-label">Loss-Shield & Executions</div>
      <div class="kpi-val amber" id="kpiTrades">--</div>
      <div class="kpi-foot" id="kpiShield">Losses Shortened: 0 | Streak: 0</div>
    </div>
  </div>

  <div class="section-title"><span>6-Pillar Deriv Market Coverage</span><span class="sub" id="feedCount">-- active feeds</span></div>
  <div class="pillars" id="pillarsGrid"></div>

  <div class="two-col">
    <div class="card">
      <div class="section-title"><span>Live Open Deriv Contracts</span><span class="sub" id="openCap">Max 3 concurrent</span></div>
      <div style="overflow-x:auto;">
        <table>
          <thead><tr><th>Contract ID</th><th>Symbol</th><th>Type</th><th>Stake</th><th>Est. Payout</th></tr></thead>
          <tbody id="openBody"><tr><td colspan="5" class="sub">Loading open positions...</td></tr></tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="section-title"><span>Compounding Trajectory Simulator</span><span class="sub" id="simResult">Projected Equity</span></div>
      <div class="slider-row">
        <div class="slider-head"><span>Risk Per Trade (%)</span><strong id="lblRisk">1.25%</strong></div>
        <input type="range" id="slRisk" min="0.5" max="3.0" step="0.25" value="1.25" oninput="drawSim()" />
      </div>
      <div class="slider-row">
        <div class="slider-head"><span>Win Rate (%) at 1:2.6 R:R</span><strong id="lblWin">45%</strong></div>
        <input type="range" id="slWin" min="30" max="65" step="1" value="45" oninput="drawSim()" />
      </div>
      <div class="slider-row">
        <div class="slider-head"><span>Trades Horizon</span><strong id="lblTrades">60 trades</strong></div>
        <input type="range" id="slTrades" min="20" max="150" step="10" value="60" oninput="drawSim()" />
      </div>
      <canvas id="simCanvas" width="520" height="190"></canvas>
    </div>
  </div>

  <div class="card">
    <div class="section-title"><span>Actual Signal & Execution Ledger (Live KV History)</span><span class="sub">Latest 25 signals</span></div>
    <div style="overflow-x:auto;">
      <table>
        <thead><tr><th>#</th><th>Pillar</th><th>Symbol</th><th>TF</th><th>Engine</th><th>Side</th><th>Entry</th><th>SL / TP</th><th>Status</th><th>Audit Thesis</th></tr></thead>
        <tbody id="ledgerBody"><tr><td colspan="10" class="sub">Loading ledger...</td></tr></tbody>
      </table>
    </div>
  </div>

<script>
let baseEquity = 10000;

function drawSim() {
  const risk = parseFloat(document.getElementById('slRisk').value);
  const winRate = parseFloat(document.getElementById('slWin').value) / 100;
  const trades = parseInt(document.getElementById('slTrades').value, 10);
  document.getElementById('lblRisk').textContent = risk.toFixed(2) + '%';
  document.getElementById('lblWin').textContent = Math.round(winRate * 100) + '%';
  document.getElementById('lblTrades').textContent = trades + ' trades';

  const rr = 2.6;
  const expR = (winRate * rr) - ((1 - winRate) * 0.85); // 0.85 avg loss factor due to 60% early-cut loss shield
  const pts = [baseEquity];
  let eq = baseEquity;
  for (let i = 1; i <= trades; i++) {
    eq = eq * (1 + (risk / 100) * expR);
    pts.push(eq);
  }
  const gainPct = (((eq - baseEquity) / baseEquity) * 100).toFixed(1);
  document.getElementById('simResult').textContent = '$' + eq.toFixed(2) + ' (' + (gainPct >= 0 ? '+' : '') + gainPct + '%)';

  const canvas = document.getElementById('simCanvas');
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const minV = Math.min(...pts) * 0.98;
  const maxV = Math.max(...pts) * 1.02;
  const span = Math.max(1, maxV - minV);

  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 1;
  for (let g = 1; g <= 3; g++) {
    const y = (h / 4) * g;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }

  ctx.strokeStyle = eq >= baseEquity ? '#10b981' : '#ef4444';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  pts.forEach((v, idx) => {
    const x = (idx / trades) * (w - 20) + 10;
    const y = h - 14 - ((v - minV) / span) * (h - 28);
    if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

async function loadStats() {
  try {
    const res = await fetch('/api/stats');
    const d = await res.json();

    const eq = d.liveEquity !== null ? d.liveEquity : d.highWaterMark;
    baseEquity = eq || 10000;
    document.getElementById('kpiEquity').textContent = '$' + Number(eq).toFixed(2);
    document.getElementById('kpiHwm').textContent = 'High-Water Mark: $' + Number(d.highWaterMark).toFixed(2);
    document.getElementById('kpiSwept').textContent = '$' + Number(d.totalSwept).toFixed(2);
    document.getElementById('kpiHarvest').textContent = 'Harvested Early Locks: $' + Number(d.riskState.harvestedProfit || 0).toFixed(2);
    document.getElementById('kpiRisk').textContent = d.params.risk_pct + '% / trade';
    document.getElementById('kpiEngine').textContent = 'Auto: ' + String(d.params.auto_execute).toUpperCase() + ' | Mode: ' + String(d.params.deriv_contract_mode).toUpperCase();
    document.getElementById('kpiTrades').textContent = d.executedCount + ' Executed / ' + d.totalSignalsCount + ' Signals';
    document.getElementById('kpiShield').textContent = 'Losses Shortened: ' + (d.riskState.lossesShortened || 0) + ' | Streak: ' + (d.riskState.consecutiveLosses || 0);

    document.getElementById('syncLine').textContent = 'Status: ' + d.connectionStatus + ' • Updated ' + new Date(d.generatedAt).toLocaleTimeString();
    document.getElementById('feedCount').textContent = d.activeFeedsCount + ' active feeds (1H + 15M)';

    const dot = document.getElementById('regimeDot');
    const rText = document.getElementById('regimeText');
    if (d.weekdayMarketsOpen) {
      dot.className = 'dot';
      rText.textContent = 'WEEKDAY FULL 6-PILLAR MODE';
    } else {
      dot.className = 'dot warn';
      rText.textContent = 'WEEKEND 24/7 SYNTHETICS + CRYPTO FOCUS';
    }

    const pillars = [
      { name: 'Synthetics (16)', desc: 'Vol 10–100, 1s Vol, Jump, Step', open: true },
      { name: 'Crash / Boom (6)', desc: 'Boom/Crash 300N, 500, 1000', open: true },
      { name: 'Crypto 24/7 (2)', desc: 'BTC/USD, ETH/USD Multipliers', open: true },
      { name: 'Forex Majors (10)', desc: 'EUR, GBP, JPY, AUD, CAD, CHF, NZD', open: d.weekdayMarketsOpen },
      { name: 'Commodities (4)', desc: 'Gold, Silver, Platinum, Palladium', open: d.weekdayMarketsOpen },
      { name: 'Stock Indices (6)', desc: 'US500, US100, US30, UK100, DE40, JP225', open: d.weekdayMarketsOpen },
    ];
    document.getElementById('pillarsGrid').innerHTML = pillars.map(p =>
      '<div class="pillar-box"><div class="pillar-name">' + p.name + '</div>' +
      '<div class="pillar-meta">' + p.desc + '</div>' +
      '<div class="pillar-meta" style="margin-top:6px;font-weight:700;color:' + (p.open ? '#10b981' : '#f59e0b') + ';">' +
      (p.open ? '● SCANNING LIVE' : '◐ WEEKEND PAUSED') + '</div></div>'
    ).join('');

    document.getElementById('openCap').textContent = d.openContracts.length + ' / ' + d.params.max_open_trades + ' slots used';
    const openBody = document.getElementById('openBody');
    if (!d.openContracts.length) {
      openBody.innerHTML = '<tr><td colspan="5" class="sub">No open contracts right now.</td></tr>';
    } else {
      openBody.innerHTML = d.openContracts.map(c =>
        '<tr><td>#' + c.contract_id + '</td><td><strong>' + (c.underlying || c.symbol) + '</strong></td>' +
        '<td>' + c.contract_type + '</td><td>$' + Number(c.buy_price || 0).toFixed(2) + '</td>' +
        '<td>$' + Number(c.payout || 0).toFixed(2) + '</td></tr>'
      ).join('');
    }

    const ledgerBody = document.getElementById('ledgerBody');
    if (!d.signals.length) {
      ledgerBody.innerHTML = '<tr><td colspan="10" class="sub">No signals recorded yet.</td></tr>';
    } else {
      ledgerBody.innerHTML = d.signals.map(s => {
        const st = String(s.status || '').toLowerCase();
        const cls = st === 'executed' ? 'b-exec' : st === 'pending' ? 'b-pend' : st === 'rejected' ? 'b-rej' : 'b-blk';
        return '<tr><td>#' + s.id + '</td><td>' + (s.pillar || 'DERIV') + '</td><td><strong>' + s.symbol + '</strong></td>' +
          '<td>' + (s.timeframe || '1H') + '</td><td>' + String(s.contractMode || '').toUpperCase() + '</td>' +
          '<td class="' + (s.direction === 'LONG' ? 'green' : 'red') + '"><strong>' + s.direction + '</strong></td>' +
          '<td>' + s.entryPrice + '</td><td>' + s.stopLoss + ' / ' + s.takeProfit + '</td>' +
          '<td><span class="badge ' + cls + '">' + st + '</span></td>' +
          '<td style="max-width:300px;color:#9ca3af;font-size:0.78rem;">' + (s.reasoning || '') + '</td></tr>';
      }).join('');
    }

    document.getElementById('slRisk').value = d.params.risk_pct || 1.25;
    drawSim();
  } catch (err) {
    document.getElementById('syncLine').textContent = 'Dashboard error: ' + err.message;
  }
}

loadStats();
</script>
</body>
</html>`;
}

async function handleMessage(message, env, requestUrl = '') {
  if (!message || !message.text || String(message.from?.id) !== String(env.ADMIN_ID)) return;
  const chatId = message.chat.id;
  const text = message.text.trim();
  const token = env.TG_BOT_TOKEN;
  const kv = env.DESK_KV;

  try {
    if (text === '/start' || text === '/help') {
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: [
          'DERIV 6-PILLAR 24/7 COMPOUNDING CLOUD DESK',
          '',
          '/dashboard — Open Live Visual Command Center & Results Dashboard',
          '/scan — Scan all active Deriv pillars (48 feeds weekdays / 34 weekends)',
          '/status — Live Deriv balance, Loss-Shield stats & open positions',
          '/manage — Run active Loss-Shortener & Profit-Lock check immediately',
          '/setparam auto_execute <true|false> — Toggle 100% hands-free execution',
          '/setparam risk_pct <1.25> — Set compounding risk % per trade',
          '/setparam deriv_contract_mode <hybrid|multiplier|options>',
          '/params — View all live parameters & loss-shield thresholds',
          '/sweep — Run 50/50 High-Water Mark profit sweep',
          '/updatehwm DERIV_DEMO <NEW_HWM> <SWEPT_ADD>',
          '/trades — View recent signals',
          '/kill — EMERGENCY CLOSE all open Deriv contracts',
          '/audit — Run deep 6-pillar historical regime report via GitHub Actions',
        ].join('\n'),
      });
      return;
    }

    if (text === '/dashboard') {
      const origin = requestUrl ? new URL(requestUrl).origin : '';
      const dashUrl = origin ? `${origin}/dashboard` : 'Open your worker URL + /dashboard in Chrome';
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: `LIVE ALPHA TRADING DESK DASHBOARD:\n${dashUrl}\n\nShows live Deriv equity, 50/50 swept reserve, open contracts, 6-pillar market status, loss-shield metrics, and your full signal ledger.`,
        reply_markup: origin
          ? { inline_keyboard: [[{ text: 'Open Live Visual Dashboard', url: dashUrl }]] }
          : undefined,
      });
      return;
    }

    if (text === '/precision') {
      const params = await getJson(kv, 'params', { ...DEFAULT_PARAMS });
      Object.assign(params, {
        risk_pct: '3.50',
        max_open_trades: '3',
        max_total_exposure_pct: '10.50',
        max_daily_loss_pct: '7.50',
        early_cut_loss_pct: '45',
        breakeven_lock_rr: '1.0',
        profit_harvest_rr: '1.8',
        min_confidence: '84',
        min_adx: '26',
        auto_execute: 'true',
      });
      await putJson(kv, 'params', params);
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: [
          'HEDGE-FUND PRECISION PROFILE ACTIVATED:',
          '• Risk/Trade: 3.50% (Max Portfolio Exposure: 10.50% across 3 slots)',
          '• Sniper Filter: AI Confidence >= 84% | ADX >= 26',
          '• Execution Shield: -45% Early Loss-Cut | +1.0R Breakeven Ratchet | +1.8R Profit Harvest',
        ].join('\n'),
      });
      return;
    }

    if (text === '/precision') {
      const params = await getJson(kv, 'params', { ...DEFAULT_PARAMS });
      Object.assign(params, {
        risk_pct: '3.50',
        max_open_trades: '3',
        max_total_exposure_pct: '10.50',
        max_daily_loss_pct: '7.50',
        early_cut_loss_pct: '45',
        breakeven_lock_rr: '1.0',
        profit_harvest_rr: '1.8',
        min_confidence: '84',
        min_adx: '26',
        auto_execute: 'true',
      });
      await putJson(kv, 'params', params);
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: [
          'HEDGE-FUND PRECISION PROFILE ACTIVATED:',
          '• Risk/Trade: 3.50% (Max Portfolio Exposure: 10.50% across 3 slots)',
          '• Sniper Filter: AI Confidence >= 84% | ADX >= 26',
          '• Execution Shield: -45% Early Loss-Cut | +1.0R Breakeven Ratchet | +1.8R Profit Harvest',
        ].join('\n'),
      });
      return;
    }

    if (text === '/manage') {
      await manageOpenPositions(chatId, env, true);
      return;
    }

    if (text.startsWith('/setkey ')) {
      const [, k, ...v] = text.split(/\s+/);
      if (!k || !v.length) return;
      const keyName = k.toUpperCase();
      let val = v.join(' ').trim();
      if (keyName === 'GH_REPO') val = normalizeRepo(val);

      const secrets = await getJson(kv, 'secrets', {});
      secrets[keyName] = val;
      await putJson(kv, 'secrets', secrets);

      if (['DERIV_TOKEN', 'GEMINI_KEY', 'CLAUDE_KEY', 'GH_PAT'].includes(keyName)) {
        await tgApi(token, 'deleteMessage', { chat_id: chatId, message_id: message.message_id }).catch(() => {});
      }

      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: ['DERIV_TOKEN', 'GEMINI_KEY', 'CLAUDE_KEY', 'GH_PAT'].includes(keyName)
          ? `Saved ${keyName} securely (message deleted).`
          : `Saved ${keyName} = ${val}`,
      });
      return;
    }

    if (text.startsWith('/setparam ')) {
      const [, p, val] = text.split(/\s+/);
      if (!p || val === undefined) return;
      const params = await getJson(kv, 'params', { ...DEFAULT_PARAMS });
      params[p.toLowerCase()] = String(val);
      await putJson(kv, 'params', params);
      await tgApi(token, 'sendMessage', { chat_id: chatId, text: `Updated ${p.toLowerCase()} = ${val}` });
      return;
    }

    if (text === '/params') {
      const saved = await getJson(kv, 'params', {});
      const merged = { ...DEFAULT_PARAMS, ...saved };
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: 'LIVE DERIV PARAMETERS:\n' + Object.entries(merged).map(([k, v]) => `${k}: ${v}`).join('\n'),
      });
      return;
    }

    if (text.startsWith('/addaccount ')) {
      const [, acctKey, assetClass, hwmStr] = text.split(/\s+/);
      const hwm = Number(hwmStr);
      if (!acctKey || Number.isNaN(hwm)) return;
      const accounts = await getJson(kv, 'accounts', {});
      const key = acctKey.toUpperCase();
      accounts[key] = {
        accountKey: key,
        assetClass: (assetClass || 'deriv').toLowerCase(),
        highWaterMark: hwm,
        totalSwept: accounts[key]?.totalSwept || 0,
        active: 1,
      };
      await putJson(kv, 'accounts', accounts);
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: `Registered ${key} | HWM: $${hwm.toFixed(2)}`,
      });
      return;
    }

    if (text === '/accounts' || text === '/status') {
      await getLiveDerivStatus(chatId, env);
      return;
    }

    if (text.startsWith('/updatehwm ')) {
      const [, acctKey, newHwm, sweptAdd] = text.split(/\s+/);
      const accounts = await getJson(kv, 'accounts', {});
      const key = acctKey?.toUpperCase();
      if (!key || !accounts[key]) return;
      accounts[key].highWaterMark = Number(newHwm);
      accounts[key].totalSwept += Number(sweptAdd || 0);
      await putJson(kv, 'accounts', accounts);
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: `Locked ${key} HWM -> $${Number(newHwm).toFixed(2)}`,
      });
      return;
    }

    if (text === '/trades') {
      const signals = await getJson(kv, 'signals', []);
      if (!signals.length) {
        await tgApi(token, 'sendMessage', { chat_id: chatId, text: 'No signals logged yet.' });
        return;
      }
      const recent = signals.slice(-8).reverse();
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: recent
          .map((r) => `#${r.id} [${r.status.toUpperCase()}] ${r.symbol} (${r.timeframe || '1H'} ${r.contractMode || 'mult'}) ${r.direction} @ ${r.entryPrice}`)
          .join('\n'),
      });
      return;
    }

    if (text === '/scan') {
      await runDerivEdgeScan(chatId, env, false);
      return;
    }

    if (text === '/audit') {
      const secrets = await getJson(kv, 'secrets', {});
      if (!secrets.GH_PAT || !secrets.GH_REPO) {
        throw new Error('Missing GH_PAT or GH_REPO.');
      }
      const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
      await dispatchGitHub(secrets.GH_PAT, secrets.GH_REPO, 'audit_regime', { chatId, params });
      await tgApi(token, 'sendMessage', { chat_id: chatId, text: 'Dispatched 6-pillar Deriv regime audit to GitHub Actions.' });
      return;
    }

    if (text === '/sweep') {
      await runProfitSweepReport(chatId, env);
      return;
    }

    if (text === '/kill') {
      const secrets = await getJson(kv, 'secrets', {});
      if (!secrets.DERIV_TOKEN) throw new Error('Missing DERIV_TOKEN.');
      const closedCount = await runDerivOtpSession(
        secrets.DERIV_TOKEN,
        secrets.DERIV_APP_ID,
        kv,
        async (sendAndWait) => {
          await sendAndWait({ sell_expired: 1 });
          const portRes = await sendAndWait({ portfolio: 1 });
          const contracts = portRes?.portfolio?.contracts || [];
          for (const c of contracts) {
            await sendAndWait({ sell: Number(c.contract_id), price: 0 });
          }
          return contracts.length;
        }
      );
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: closedCount > 0 ? `KILL-SWITCH: Closed ${closedCount} open Deriv contract(s).` : 'KILL-SWITCH: Deriv Demo is already flat.',
      });
      return;
    }

    if (text.startsWith('/eval ')) {
      const snapshot = JSON.parse(text.slice(6));
      await processSignalSnapshot(snapshot, chatId, env, false);
    }
  } catch (topErr) {
    await tgApi(token, 'sendMessage', {
      chat_id: chatId,
      text: `COMMAND ERROR: ${topErr.message}`,
    });
  }
}

async function handleCallback(cq, env) {
  if (!cq || String(cq.from?.id) !== String(env.ADMIN_ID)) return;
  const token = env.TG_BOT_TOKEN;
  const kv = env.DESK_KV;

  await tgApi(token, 'answerCallbackQuery', { callback_query_id: cq.id });

  const [action, idStr] = (cq.data || '').split(':');
  const signalId = Number(idStr);
  const chatId = cq.message?.chat?.id;
  const messageId = cq.message?.message_id;
  if (!signalId || !chatId) return;

  const signals = await getJson(kv, 'signals', []);
  const sig = signals.find((s) => s.id === signalId);
  if (!sig) return;

  if (action === 'rej') {
    sig.status = 'rejected';
    await putJson(kv, 'signals', signals);
    await tgApi(token, 'editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: `Signal #${signalId} rejected.`,
    });
    return;
  }

  if (action === 'exec') {
    if (sig.status !== 'pending') {
      await tgApi(token, 'sendMessage', { chat_id: chatId, text: `Signal #${signalId} already ${sig.status}.` });
      return;
    }
    sig.status = 'executing';
    await putJson(kv, 'signals', signals);
    await tgApi(token, 'editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: `EXECUTING #${signalId} (${sig.symbol} ${sig.direction} via ${sig.contractMode.toUpperCase()})...`,
    });

    try {
      const secrets = await getJson(kv, 'secrets', {});
      const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
      if (!secrets.DERIV_TOKEN) throw new Error('Missing DERIV_TOKEN.');

      const report = await executeDerivEdge(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, sig, params, kv);
      sig.status = 'executed';
      sig.execReport = report;
      await putJson(kv, 'signals', signals);
      await tgApi(token, 'sendMessage', { chat_id: chatId, text: `EXECUTION REPORT:\n${report}` });
    } catch (err) {
      sig.status = 'failed';
      await putJson(kv, 'signals', signals);
      await tgApi(token, 'sendMessage', { chat_id: chatId, text: `Execution error: ${err.message}` });
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'GET') {
      if (url.pathname === '/dashboard') {
        return new Response(renderDashboardHtml(), {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      if (url.pathname === '/api/stats') {
        const stats = await buildDashboardPayload(env);
        return new Response(JSON.stringify(stats), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Deriv 6-Pillar 24/7 Trading Desk Active — Visit /dashboard for Live Command Center', {
        status: 200,
      });
    }

    try {
      const update = await request.json();
      if (update.message) {
        ctx.waitUntil(handleMessage(update.message, env, request.url));
      } else if (update.callback_query) {
        ctx.waitUntil(handleCallback(update.callback_query, env));
      }
    } catch (e) {
      console.error(e);
    }
    return new Response('OK', { status: 200 });
  },

  async scheduled(event, env, ctx) {
    const chatId = env.ADMIN_ID;
    ctx.waitUntil(
      (async () => {
        try {
          if (event.cron === '55 23 * * *') {
            await runProfitSweepReport(chatId, env);
            return;
          }
          // Step 1: Actively protect & harvest open positions before scanning new entries
          await manageOpenPositions(chatId, env, false);
          // Step 2: Scan all open Deriv pillars (48 feeds weekdays, 34 feeds weekends)
          await runDerivEdgeScan(chatId, env, true);
        } catch (err) {
          await tgApi(env.TG_BOT_TOKEN, 'sendMessage', {
            chat_id: chatId,
            text: `CRON ALERT: ${err.message}`,
          });
        }
      })()
    );
  },
};