const DEFAULT_PARAMS = {
  risk_pct: '1.25',
  min_rr: '2.6',
  min_confidence: '76',
  sweep_ratio: '0.50',
  auto_execute: 'false',
  gemini_model: 'gemini-3.5-flash-lite',
  ema_fast: '50',
  ema_slow: '200',
  rsi_long_max: '42',
  rsi_short_min: '58',
  min_adx: '22',
  deriv_multiplier: '50',
  deriv_contract_mode: 'hybrid', // 'hybrid' | 'multiplier' | 'options'
  deriv_fallback_focus: 'true',  // Widens RSI pullback band (<=48 / >=52) on 24/7 Deriv when primary scan is quiet
  extensive_scan: 'true',        // Scans both 1H and 15M timeframes
  cooldown_hours: '4',
};

const DERIV_PUBLIC_ENDPOINTS = [
  'https://api-core.deriv.com/options/v1/ws/public',
  'https://api.derivws.com/trading/v1/options/ws/public',
];

const DERIV_247_SYMBOLS = [
  'R_10', 'R_25', 'R_50', 'R_75', 'R_100',
  '1HZ10V', '1HZ25V', '1HZ50V', '1HZ75V', '1HZ100V',
  'JD10', 'JD25', 'JD50', 'JD75', 'JD100',
  'cryBTCUSD', 'cryETHUSD',
];

const DERIV_INTRADAY_15M_SYMBOLS = [
  'R_75', 'R_100', '1HZ75V', '1HZ100V', 'JD50', 'JD75', 'cryBTCUSD', 'cryETHUSD',
];

const DERIV_WEEKDAY_FX_SYMBOLS = [
  'frxEURUSD', 'frxGBPUSD', 'frxUSDJPY', 'frxAUDUSD', 'frxUSDCAD',
  'frxXAUUSD', 'frxXAGUSD',
];

const QUANT_AUDITOR_SYSTEM = [
  'You are an institutional quantitative risk auditor for Deriv multi-asset markets (Synthetics, Crypto, Forex, Commodities).',
  'The deterministic quant engine has ALREADY verified macro trend alignment and EMA-50 slope:',
  '- LONG (Bullish Pullback): last_close > ema_slow, ema_fast >= ema_slow, rising EMA50 slope, and RSI in the 28-48 dip-buying zone.',
  '- SHORT (Bearish Pullback): last_close < ema_slow, ema_fast <= ema_slow, falling EMA50 slope, and RSI in the 52-72 rally-selling zone.',
  'CRITICAL RULE: In a verified downtrend, RSI 52-72 is the REQUIRED bearish pullback entry zone (selling a relief bounce)—do NOT reject RSI 52-72 as upward momentum. In a verified uptrend, RSI 28-48 is the REQUIRED bullish pullback entry zone—do NOT reject RSI 28-48 as downward momentum.',
  'Approve clean trend-pullback setups with confidence >= 78. Veto ONLY if ADX < 19 (dead sideways chop) or RSI is at an extreme blow-off (> 76 for SHORT or < 24 for LONG). Return ONLY raw JSON.',
].join(' ');

function getAssetPillar(symbol) {
  if (symbol.startsWith('cry')) return 'CRYPTO';
  if (symbol === 'frxXAUUSD' || symbol === 'frxXAGUSD') return 'COMMODITIES';
  if (symbol.startsWith('frx')) return 'FOREX';
  return 'SYNTHETICS';
}

function isForexMarketOpen() {
  const now = new Date();
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  if (day === 6) return false;
  if (day === 5 && hour >= 21) return false;
  if (day === 0 && hour < 21) return false;
  return true;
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
      const CHUNK_SIZE = 8;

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function evaluateSetup(snapshot, params, geminiKey) {
  const minConf = Number(params.min_confidence || 76);
  const geminiModel = params.gemini_model || 'gemini-3.5-flash-lite';
  const baseRisk = Number(params.risk_pct || 1.25);

  const levels = buildDeterministicLevels(snapshot, params);
  if (!levels) {
    return {
      approved: false,
      reason: `Quant Rule Filter: Price (${snapshot.last_close}), EMA50 (${snapshot.ema_fast}, prev5: ${snapshot.ema_fast_prev5 ?? 'n/a'}), EMA200 (${snapshot.ema_slow}), and RSI (${snapshot.rsi14}) are not aligned with trend + EMA50 slope.`,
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

  return {
    approved: true,
    engine,
    direction: levels.direction,
    entry: levels.entry,
    stopLoss: levels.stopLoss,
    takeProfit: levels.takeProfit,
    riskPct: baseRisk,
    reasoning: `[Conf ${audit.confidence}% | R:R 1:${levels.rrRatio}] ${audit.thesis}`,
  };
}

async function executeDerivEdge(derivToken, derivAppId, sig, params, kv = null) {
  return runDerivOtpSession(derivToken, derivAppId, kv, async (sendAndWait) => {
    const balRes = await sendAndWait({ balance: 1 });
    const equity = Number(balRes.balance?.balance || 0);
    const stake = Number(Math.max(1.0, equity * (sig.riskPct / 100.0)).toFixed(2));
    const requestedEngine = String(sig.contractMode || params.deriv_contract_mode || 'multiplier').toLowerCase();
    const pillar = getAssetPillar(sig.symbol);

    // Deriv 2026 contracts_for takes ONLY { contracts_for: symbol } (no currency/product_type)
    let available = [];
    try {
      const contractsRes = await sendAndWait({ contracts_for: sig.symbol });
      available = contractsRes.contracts_for?.available || [];
    } catch {
      available = [];
    }
    if (!available.length) {
      try {
        const pubRes = await openPublicWsBatch([{ contracts_for: sig.symbol }]);
        available = pubRes[0]?.contracts_for?.available || [];
      } catch {
        available = [];
      }
    }

    const desiredOptType = sig.direction === 'LONG' ? 'CALL' : 'PUT';
    const optContract =
      available.find((c) => c.contract_type === desiredOptType) ||
      available.find((c) => c.contract_type === (sig.direction === 'LONG' ? 'CALLE' : 'PUTE'));

    // Engine A: Digital Options (CALL / PUT Rise/Fall)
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

    // Engine B: Multipliers with smart defaults + self-healing multiplier range retry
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
  const decision = await evaluateSetup(snapshot, params, secrets.GEMINI_KEY);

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
    const execReport = await executeDerivEdge(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, saved, params, kv);
    saved.status = 'executed';
    await putJson(kv, 'signals', signals);
    await tgApi(token, 'sendMessage', {
      chat_id: chatId,
      text: `AUTO-EXECUTED #${saved.id}:\n${execReport}\n\n${saved.reasoning}`,
    });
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

  const fxOpen = isForexMarketOpen();
  const h1Symbols = fxOpen ? [...DERIV_247_SYMBOLS, ...DERIV_WEEKDAY_FX_SYMBOLS] : [...DERIV_247_SYMBOLS];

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
      text: `Scanning ${scanTargets.length} Deriv feeds across Synthetics, Crypto${fxOpen ? ', Forex & Metals' : ' (FX weekend closed)'}...`,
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
        `DERIV 4-PILLAR SCAN (${computedList.length}/${scanTargets.length} feeds | FX/Metals: ${fxOpen ? 'OPEN' : 'WEEKEND-24/7'}):`,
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
  const derivAcct = accounts.find((a) => a.assetClass === 'deriv');
  const hwm = derivAcct ? Number(derivAcct.highWaterMark) : 10000;
  const swept = derivAcct ? Number(derivAcct.totalSwept || 0) : 0;

  const statusData = await runDerivOtpSession(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, async (sendAndWait) => {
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
      `DERIV UNIFIED DESK STATUS`,
      `Equity: $${statusData.equity.toFixed(2)} ${statusData.currency} | HWM: $${hwm.toFixed(2)} | Swept: $${swept.toFixed(2)}`,
      `Engine Mode: ${String(params.deriv_contract_mode).toUpperCase()} | Auto-Execute: ${params.auto_execute}`,
      `Open Positions (${statusData.contracts.length}):`,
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

  const eq = await runDerivOtpSession(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, async (sendAndWait) => {
    const balRes = await sendAndWait({ balance: 1 });
    return Number(balRes.balance?.balance || 0);
  });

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
      text: `50/50 PROFIT SWEEP REPORT:\n[DERIV_DEMO] Equity $${eq.toFixed(2)} <= HWM $${hwm.toFixed(2)} (No sweep needed)`,
    });
  }
}

async function handleMessage(message, env) {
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
          'DERIV 4-PILLAR 24/7 CLOUD DESK (SYNTHETICS • CRYPTO • FOREX • METALS)',
          '',
          '/scan — Scan all 32 Deriv feeds (1H + 15M) + 24/7 Focus Mode',
          '/status — Live Deriv balance, open positions & engine mode',
          '/setparam deriv_contract_mode <hybrid|multiplier|options>',
          '/setparam auto_execute <true|false>',
          '/setparam <PARAM> <VAL> — risk_pct, min_rr, min_confidence, min_adx, deriv_multiplier',
          '/params — View all live parameters',
          '/sweep — Run 50/50 High-Water Mark profit sweep',
          '/updatehwm DERIV_DEMO <NEW_HWM> <SWEPT_ADD>',
          '/trades — View recent signals',
          '/kill — EMERGENCY CLOSE all open Deriv contracts',
          '/audit — Run deep 4-pillar historical regime report via GitHub Actions',
        ].join('\n'),
      });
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
      await tgApi(token, 'sendMessage', { chat_id: chatId, text: 'Dispatched 4-pillar Deriv regime audit to GitHub Actions.' });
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
    if (request.method !== 'POST') {
      return new Response('Deriv 4-Pillar 24/7 Trading Desk Active', { status: 200 });
    }
    try {
      const update = await request.json();
      if (update.message) {
        ctx.waitUntil(handleMessage(update.message, env));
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