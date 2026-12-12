const DEFAULT_PARAMS = {
  risk_pct: '1.5',
  prop_risk_pct: '0.6',
  prop_max_daily_dd_pct: '3.0',
  min_rr: '2.5',
  min_confidence: '75',
  sweep_ratio: '0.50',
  auto_execute: 'false',
  gemini_model: 'gemini-3.5-flash-lite',
  ema_fast: '50',
  ema_slow: '200',
  rsi_long_max: '42',
  rsi_short_min: '58',
  min_adx: '20',
  deriv_multiplier: '50',
};

const DERIV_PUBLIC_ENDPOINTS = [
  'https://api-core.deriv.com/options/v1/ws/public',
  'https://api.derivws.com/trading/v1/options/ws/public',
  'https://ws.derivws.com/websockets/v3?app_id=1089',
];

const DERIV_SYMBOLS = ['R_75', 'R_100', '1HZ75V', 'cryBTCUSD', 'cryETHUSD', 'frxXAUUSD', 'frxEURUSD'];

const QUANT_AUDITOR_SYSTEM =
  'You are an institutional quantitative risk & structure auditor. A deterministic algorithm has already computed the exact entry, stop_loss (1.5x ATR), and take_profit (>= 2.5x R:R). Audit the market structure, trend alignment (ema_fast vs ema_slow), trend strength (adx14 >= 20), and RSI pullback quality. Approve valid trend-pullback setups with confidence >= 75; veto only if macro structure is broken, ADX shows dead chop (< 18), or volatility is abnormal. Return ONLY raw JSON.';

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

async function openWsSession(wsUrl, requestsList, authorizeToken = null) {
  const resp = await fetch(wsUrl, {
    headers: { Upgrade: 'websocket' },
  });
  const ws = resp.webSocket;
  if (!ws) {
    throw new Error(`HTTP ${resp.status} from ${wsUrl}`);
  }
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
    if (authorizeToken) {
      await sendAndWait({ authorize: authorizeToken });
    }
    const results = [];
    for (const req of requestsList) {
      results.push(await sendAndWait(req));
    }
    return results;
  } finally {
    try {
      ws.close();
    } catch {}
  }
}

async function getDerivOtpWsUrl(derivToken, derivAppId = null) {
  const headers = {
    Authorization: `Bearer ${derivToken}`,
    'Content-Type': 'application/json',
  };
  if (derivAppId) headers['Deriv-App-ID'] = String(derivAppId).trim();

  const acctsRes = await fetch('https://api.derivws.com/trading/v1/options/accounts', { headers });
  const acctsJson = await acctsRes.json();
  if (!acctsRes.ok) {
    const errMsg = acctsJson.errors?.[0]?.message || JSON.stringify(acctsJson).slice(0, 180);
    throw new Error(`Deriv Accounts API (${acctsRes.status}): ${errMsg}`);
  }
  const list = Array.isArray(acctsJson.data) ? acctsJson.data : acctsJson.data?.accounts || [];
  const demoAcct = list.find((a) => a.account_type === 'demo' || String(a.id || a.account_id).startsWith('DOT')) || list[0];
  const accountId = demoAcct?.id || demoAcct?.account_id;
  if (!accountId) throw new Error('No Deriv Options account found for this token.');

  const otpRes = await fetch(`https://api.derivws.com/trading/v1/options/accounts/${accountId}/otp`, {
    method: 'POST',
    headers,
  });
  const otpJson = await otpRes.json();
  if (!otpRes.ok || !otpJson.data?.url) {
    const errMsg = otpJson.errors?.[0]?.message || JSON.stringify(otpJson).slice(0, 180);
    throw new Error(`Deriv OTP API (${otpRes.status}): ${errMsg}`);
  }
  return otpJson.data.url.replace(/^wss:\/\//i, 'https://');
}

async function derivEdgeBatch(requestsList, derivToken = null, derivAppId = null) {
  let lastErr = null;

  // 1. Try public endpoints (and direct authorize if a legacy token is passed)
  for (const url of DERIV_PUBLIC_ENDPOINTS) {
    try {
      return await openWsSession(url, requestsList, derivToken);
    } catch (err) {
      lastErr = err;
    }
  }

  // 2. If authenticated call failed, try Deriv's 2026 REST OTP WebSocket flow
  if (derivToken) {
    try {
      const otpHttpUrl = await getDerivOtpWsUrl(derivToken, derivAppId);
      return await openWsSession(otpHttpUrl, requestsList, null);
    } catch (otpErr) {
      throw new Error(
        `${otpErr.message} | Tip: Generate a Personal Access Token (PAT) + App ID at https://developers.deriv.com and save both via /setkey DERIV_TOKEN <pat> and /setkey DERIV_APP_ID <app_id>.`
      );
    }
  }

  throw lastErr || new Error('All Deriv WebSocket endpoints failed.');
}

// --- Deterministic Quantitative Indicators (EMA, RSI, ATR, ADX) ---
function computeIndicators(candles, params) {
  const fastLen = Number(params.ema_fast || 50);
  const slowLen = Number(params.ema_slow || 200);
  const closes = candles.map((c) => Number(c.close));
  const highs = candles.map((c) => Number(c.high));
  const lows = candles.map((c) => Number(c.low));
  const n = closes.length;

  const calcEmaSeries = (arr, len) => {
    const k = 2 / (len + 1);
    const out = [arr[0]];
    for (let i = 1; i < arr.length; i++) {
      out.push(arr[i] * k + out[i - 1] * (1 - k));
    }
    return out;
  };

  const emaFastArr = calcEmaSeries(closes, fastLen);
  const emaSlowArr = calcEmaSeries(closes, slowLen);

  let gains = 0;
  let losses = 0;
  for (let i = n - 14; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  const rs = losses === 0 ? 100 : gains / losses;
  const rsi14 = 100 - 100 / (1 + rs);

  const trs = [];
  const plusDMs = [];
  const minusDMs = [];
  for (let i = 1; i < n; i++) {
    const tr = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1])
    );
    const upMove = highs[i] - highs[i - 1];
    const downMove = lows[i - 1] - lows[i];
    trs.push(tr);
    plusDMs.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDMs.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }

  const sliceStart = Math.max(0, trs.length - 14);
  const atr14 = trs.slice(sliceStart).reduce((a, b) => a + b, 0) / 14;
  const pDM14 = plusDMs.slice(sliceStart).reduce((a, b) => a + b, 0) / 14;
  const mDM14 = minusDMs.slice(sliceStart).reduce((a, b) => a + b, 0) / 14;
  const pDI = atr14 > 0 ? (pDM14 / atr14) * 100 : 0;
  const mDI = atr14 > 0 ? (mDM14 / atr14) * 100 : 0;
  const adx14 = pDI + mDI > 0 ? (Math.abs(pDI - mDI) / (pDI + mDI)) * 100 : 0;

  return {
    last_close: Number(closes[n - 1].toFixed(5)),
    ema_fast: Number(emaFastArr[n - 1].toFixed(5)),
    ema_slow: Number(emaSlowArr[n - 1].toFixed(5)),
    rsi14: Number(rsi14.toFixed(2)),
    atr14: Number(atr14.toFixed(5)),
    adx14: Number(adx14.toFixed(2)),
  };
}

function buildDeterministicLevels(snapshot, params) {
  const minRr = Math.max(2.5, Number(params.min_rr || 2.5));
  const entry = Number(snapshot.last_close);
  const atr = Number(snapshot.atr14);
  const emaFast = Number(snapshot.ema_fast);
  const emaSlow = Number(snapshot.ema_slow);
  const rsi = Number(snapshot.rsi14);

  const isLong = entry > emaSlow && emaFast >= emaSlow && rsi <= 52;
  const isShort = entry < emaSlow && emaFast <= emaSlow && rsi >= 48;

  if (!isLong && !isShort) return null;

  const stopDist = atr * 1.5;
  const tpDist = stopDist * minRr;

  if (isLong) {
    return {
      direction: 'LONG',
      entry: Number(entry.toFixed(5)),
      stopLoss: Number((entry - stopDist).toFixed(5)),
      takeProfit: Number((entry + tpDist).toFixed(5)),
      rrRatio: minRr,
    };
  }
  return {
    direction: 'SHORT',
    entry: Number(entry.toFixed(5)),
    stopLoss: Number((entry + stopDist).toFixed(5)),
    takeProfit: Number((entry - tpDist).toFixed(5)),
    rrRatio: minRr,
  };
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
    if (res.ok) {
      return extractJson(data.candidates?.[0]?.content?.parts?.[0]?.text || '');
    }
    lastErr = new Error(`Gemini (${m}) HTTP ${res.status}: ${data.error?.message || JSON.stringify(data).slice(0, 180)}`);
    if (res.status !== 404) throw lastErr;
  }
  throw lastErr;
}

async function evaluateSetup(snapshot, params, geminiKey) {
  const minConf = Number(params.min_confidence || 75);
  const geminiModel = params.gemini_model || 'gemini-3.5-flash-lite';
  const baseRisk =
    snapshot.asset_class === 'propfirm'
      ? Number(params.prop_risk_pct || 0.6)
      : Number(params.risk_pct || 1.5);

  const levels = buildDeterministicLevels(snapshot, params);
  if (!levels) {
    return {
      approved: false,
      reason: `Quant Rule Filter: Price (${snapshot.last_close}), EMA50 (${snapshot.ema_fast}), EMA200 (${snapshot.ema_slow}), and RSI (${snapshot.rsi14}) are not aligned in a trend pullback.`,
    };
  }

  const audit = await callGemini(
    geminiKey,
    geminiModel,
    QUANT_AUDITOR_SYSTEM,
    `Telemetry: ${JSON.stringify(snapshot)}\nCalculated Levels (1.5x ATR Stop, ${levels.rrRatio}x R:R): ${JSON.stringify(levels)}\nReturn ONLY JSON: {"approved":boolean,"confidence":number,"thesis":"2 concise sentences explaining trend, pullback, and R:R edge"}`
  );

  if (!audit.approved || Number(audit.confidence) < minConf) {
    return {
      approved: false,
      reason: `AI Risk Filter (${audit.confidence || 0}%): ${audit.thesis || 'Unfavorable market structure.'}`,
    };
  }

  return {
    approved: true,
    direction: levels.direction,
    entry: levels.entry,
    stopLoss: levels.stopLoss,
    takeProfit: levels.takeProfit,
    riskPct: baseRisk,
    reasoning: `[Conf ${audit.confidence}% | R:R 1:${levels.rrRatio}] ${audit.thesis}`,
  };
}

async function executeDerivEdge(derivToken, derivAppId, sig, params) {
  const otpHttpUrl = await getDerivOtpWsUrl(derivToken, derivAppId);
  const resp = await fetch(otpHttpUrl, {
    headers: { Upgrade: 'websocket' },
  });
  const ws = resp.webSocket;
  if (!ws) {
    throw new Error(`HTTP ${resp.status} from ${otpHttpUrl}`);
  }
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
    const balRes = await sendAndWait({ balance: 1 });
    const equity = Number(balRes.balance?.balance || 0);
    const stake = Number(Math.max(1.0, equity * (sig.riskPct / 100.0)).toFixed(2));

    const desiredMult = Number(params.deriv_multiplier || 50);
    let mult = desiredMult;
    try {
      const contractsRes = await sendAndWait({
        contracts_for: sig.symbol,
        currency: 'USD',
        product_type: 'basic',
      });
      const available = contractsRes.contracts_for?.available || [];
      const multContract = available.find((c) => c.contract_type === 'MULTUP');
      if (multContract?.multiplier_range?.length) {
        const valid = multContract.multiplier_range.map(Number);
        mult = valid.reduce((prev, curr) =>
          Math.abs(curr - desiredMult) < Math.abs(prev - desiredMult) ? curr : prev
        );
      }
    } catch {
      if (sig.symbol.startsWith('R_') || sig.symbol.startsWith('1HZ')) mult = 80;
      else if (sig.symbol.startsWith('cry')) mult = 20;
    }

    const entry = Number(sig.entryPrice);
    const stopPct = entry > 0 ? Math.abs(entry - Number(sig.stopLoss)) / entry : 0.01;
    const tpPct = entry > 0 ? Math.abs(Number(sig.takeProfit) - entry) / entry : 0.025;

    const slDollars = Number(Math.min(stake * 0.95, Math.max(1.0, stake * stopPct * mult)).toFixed(2));
    const tpDollars = Number(Math.max(slDollars * Number(params.min_rr || 2.5), stake * tpPct * mult).toFixed(2));
    const contractType = sig.direction === 'LONG' ? 'MULTUP' : 'MULTDOWN';

    const buyRes = await sendAndWait({
      buy: 1,
      price: stake,
      parameters: {
        amount: stake,
        basis: 'stake',
        contract_type: contractType,
        currency: 'USD',
        symbol: sig.symbol,
        multiplier: mult,
        limit_order: {
          stop_loss: slDollars,
          take_profit: tpDollars,
        },
      },
    });

    return `[DERIV_DEMO] Opened ${contractType} ${sig.symbol} | Equity: $${equity.toFixed(2)} | Stake: $${stake} (x${mult}) | SL: -$${slDollars} / TP: +$${tpDollars} | Contract #${buyRes.buy?.contract_id}`;
  } finally {
    try {
      ws.close();
    } catch {}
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
          'BINANCE + DERIV + PROP FIRM CLOUD DESK',
          '',
          '/setkey <NAME> <VAL> — GEMINI_KEY, DERIV_TOKEN, DERIV_APP_ID, GH_PAT, GH_REPO',
          '/setparam <PARAM> <VAL> — risk_pct, prop_risk_pct, min_rr, min_confidence, min_adx, auto_execute',
          '/params — View live settings',
          '/addaccount <KEY> <binance|deriv|propfirm> <HWM>',
          '/toggleaccount <KEY> <1|0> — Enable or pause an account',
          '/accounts — List accounts & High-Water Marks',
          '/scan — Scan all 7 Deriv markets live on Cloudflare Edge',
          '/sweep — Run 50/50 High-Water Mark profit sweep',
          '/trades — View recent signals',
          '/kill — EMERGENCY FLATTEN all open positions',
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
        text: 'LIVE PARAMETERS:\n' + Object.entries(merged).map(([k, v]) => `${k}: ${v}`).join('\n'),
      });
      return;
    }

    if (text.startsWith('/addaccount ')) {
      const [, acctKey, assetClass, hwmStr] = text.split(/\s+/);
      const hwm = Number(hwmStr);
      if (!acctKey || !assetClass || Number.isNaN(hwm)) return;
      const accounts = await getJson(kv, 'accounts', {});
      const key = acctKey.toUpperCase();
      accounts[key] = {
        accountKey: key,
        assetClass: assetClass.toLowerCase(),
        highWaterMark: hwm,
        totalSwept: accounts[key]?.totalSwept || 0,
        active: 1,
      };
      await putJson(kv, 'accounts', accounts);
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: `Registered ${key} (${assetClass.toLowerCase()}) | HWM: $${hwm.toFixed(2)}`,
      });
      return;
    }

    if (text.startsWith('/toggleaccount ')) {
      const [, acctKey, flagStr] = text.split(/\s+/);
      if (!acctKey) return;
      const accounts = await getJson(kv, 'accounts', {});
      const key = acctKey.toUpperCase();
      if (!accounts[key]) return;
      accounts[key].active = Number(flagStr) === 1 ? 1 : 0;
      await putJson(kv, 'accounts', accounts);
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: `Account ${key} set to ${accounts[key].active === 1 ? 'ACTIVE' : 'PAUSED'}.`,
      });
      return;
    }

    if (text === '/accounts') {
      const accounts = Object.values(await getJson(kv, 'accounts', {}));
      if (!accounts.length) {
        await tgApi(token, 'sendMessage', { chat_id: chatId, text: 'No accounts registered yet.' });
        return;
      }
      const list = accounts
        .map(
          (a) =>
            `${a.active ? '[ON]' : '[OFF]'} ${a.accountKey} [${a.assetClass}] | HWM: $${a.highWaterMark.toFixed(2)} | Swept: $${a.totalSwept.toFixed(2)}`
        )
        .join('\n');
      await tgApi(token, 'sendMessage', { chat_id: chatId, text: list });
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
      const recent = signals.slice(-6).reverse();
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: recent
          .map((r) => `#${r.id} [${r.status.toUpperCase()}] ${r.symbol} ${r.direction} @ ${r.entryPrice}`)
          .join('\n'),
      });
      return;
    }

    if (text === '/scan') {
      const statusMsg = await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: 'Scanning all 7 Deriv markets via api-core.deriv.com...',
      });
      const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
      const rsiLong = Number(params.rsi_long_max || 42);
      const rsiShort = Number(params.rsi_short_min || 58);
      const minAdx = Number(params.min_adx || 20);

      const candleRequests = DERIV_SYMBOLS.map((sym) => ({
        ticks_history: sym,
        adjust_start_time: 1,
        count: 220,
        end: 'latest',
        granularity: 3600,
        style: 'candles',
      }));

      const responses = await derivEdgeBatch(candleRequests);
      const summaries = [];
      let triggered = 0;

      for (let i = 0; i < DERIV_SYMBOLS.length; i++) {
        const sym = DERIV_SYMBOLS[i];
        const candles = responses[i]?.candles || [];
        if (candles.length < 200) continue;

        const ind = computeIndicators(candles, params);
        const trendTag = ind.ema_fast >= ind.ema_slow ? 'UP' : 'DN';
        summaries.push(`${sym}: ${trendTag} | RSI ${ind.rsi14} | ADX ${ind.adx14}`);

        const bullish =
          ind.last_close > ind.ema_slow &&
          ind.ema_fast >= ind.ema_slow &&
          ind.adx14 >= minAdx &&
          ind.rsi14 <= rsiLong;

        const bearish =
          ind.last_close < ind.ema_slow &&
          ind.ema_fast <= ind.ema_slow &&
          ind.adx14 >= minAdx &&
          ind.rsi14 >= rsiShort;

        if (bullish || bearish) {
          triggered++;
          const snap = { asset_class: 'deriv', symbol: sym, timeframe: '1H', ...ind };
          await tgApi(token, 'sendMessage', {
            chat_id: chatId,
            text: `SETUP DETECTED (DERIV - ${sym}):\n/eval ${JSON.stringify(snap)}`,
          });
        }
      }

      await tgApi(token, 'editMessageText', {
        chat_id: chatId,
        message_id: statusMsg.result?.message_id,
        text: [
          `1H EDGE SCAN COMPLETE (${summaries.length}/7 Deriv markets checked):`,
          ...summaries,
          '',
          triggered > 0
            ? `${triggered} high-probability setup(s) detected above!`
            : `No RSI <= ${rsiLong} / >= ${rsiShort} + ADX >= ${minAdx} pullback setups right now.`,
        ].join('\n'),
      });
      return;
    }

    if (text === '/kill') {
      const secrets = await getJson(kv, 'secrets', {});
      const reports = [];
      if (secrets.DERIV_TOKEN) {
        const [portRes] = await derivEdgeBatch(
          [{ sell_expired: 1 }, { portfolio: 1 }],
          secrets.DERIV_TOKEN,
          secrets.DERIV_APP_ID
        );
        const contracts = portRes?.portfolio?.contracts || [];
        if (contracts.length) {
          const sellReqs = contracts.map((c) => ({ sell: Number(c.contract_id), price: 0 }));
          await derivEdgeBatch(sellReqs, secrets.DERIV_TOKEN, secrets.DERIV_APP_ID);
          reports.push(`Closed ${contracts.length} open Deriv contract(s).`);
        } else {
          reports.push('Deriv Demo: No open positions.');
        }
      }
      if (secrets.GH_PAT && secrets.GH_REPO) {
        await dispatchGitHub(secrets.GH_PAT, secrets.GH_REPO, 'kill_all', { chatId }).catch(() => {});
      }
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: 'KILL-SWITCH REPORT:\n' + (reports.join('\n') || 'All accounts flat.'),
      });
      return;
    }

    if (text === '/sweep') {
      const secrets = await getJson(kv, 'secrets', {});
      const accounts = Object.values(await getJson(kv, 'accounts', {}));
      const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
      const sweepRatio = Number(params.sweep_ratio || 0.5);
      const reports = [];

      if (secrets.DERIV_TOKEN) {
        const [balRes] = await derivEdgeBatch([{ balance: 1 }], secrets.DERIV_TOKEN, secrets.DERIV_APP_ID);
        const eq = Number(balRes.balance?.balance || 0);
        const derivAcct = accounts.find((a) => a.assetClass === 'deriv');
        const hwm = derivAcct ? Number(derivAcct.highWaterMark) : 10000;
        if (eq > hwm) {
          const gain = eq - hwm;
          const reserve = Number((gain * sweepRatio).toFixed(2));
          const newHwm = Number((hwm + (gain - reserve)).toFixed(2));
          reports.push(
            `[DERIV_DEMO] Equity $${eq.toFixed(2)} > HWM $${hwm.toFixed(2)} | Gain: +$${gain.toFixed(2)} | 50% Reserve: $${reserve.toFixed(2)}\nLock: /updatehwm DERIV_DEMO ${newHwm} ${reserve}`
          );
        } else {
          reports.push(`[DERIV_DEMO] Equity $${eq.toFixed(2)} <= HWM $${hwm.toFixed(2)} (No sweep needed)`);
        }
      }
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: '50/50 PROFIT SWEEP REPORT:\n' + (reports.join('\n') || 'Add DERIV_TOKEN via /setkey DERIV_TOKEN <token> first.'),
      });
      return;
    }

    if (text.startsWith('/eval ')) {
      const sent = await tgApi(token, 'sendMessage', { chat_id: chatId, text: 'Auditing setup with Gemini AI...' });
      const statusMsgId = sent.result?.message_id;
      try {
        const snapshot = JSON.parse(text.slice(6));
        const secrets = await getJson(kv, 'secrets', {});
        if (!secrets.GEMINI_KEY) throw new Error('Missing GEMINI_KEY. Set with /setkey GEMINI_KEY <key>');
        const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
        const activeAccts = Object.values(await getJson(kv, 'accounts', {})).filter((a) => a.active === 1);

        const decision = await evaluateSetup(snapshot, params, secrets.GEMINI_KEY);
        if (!decision.approved) {
          await tgApi(token, 'editMessageText', {
            chat_id: chatId,
            message_id: statusMsgId,
            text: `FILTERED:\n${decision.reason}`,
          });
          return;
        }

        const signals = await getJson(kv, 'signals', []);
        const saved = {
          id: signals.length + 1,
          assetClass: snapshot.asset_class,
          symbol: snapshot.symbol,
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

        if (params.auto_execute === 'true' && saved.assetClass === 'deriv' && secrets.DERIV_TOKEN) {
          const execReport = await executeDerivEdge(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, saved, params);
          saved.status = 'executed';
          await putJson(kv, 'signals', signals);
          await tgApi(token, 'editMessageText', {
            chat_id: chatId,
            message_id: statusMsgId,
            text: `AUTO-EXECUTED #${saved.id}:\n${execReport}\n\n${saved.reasoning}`,
          });
          return;
        }

        await tgApi(token, 'editMessageText', {
          chat_id: chatId,
          message_id: statusMsgId,
          text: [
            `SIGNAL #${saved.id} APPROVED (${saved.assetClass.toUpperCase()})`,
            `${saved.symbol} ${saved.direction} | Risk: ${saved.riskPct}%`,
            `Entry: ${saved.entryPrice} | SL: ${saved.stopLoss} | TP: ${saved.takeProfit}`,
            ``,
            saved.reasoning,
          ].join('\n'),
          reply_markup: {
            inline_keyboard: [
              [
                { text: 'Execute Across Accounts', callback_data: `exec:${saved.id}` },
                { text: 'Reject', callback_data: `rej:${saved.id}` },
              ],
            ],
          },
        });
      } catch (err) {
        await tgApi(token, 'editMessageText', {
          chat_id: chatId,
          message_id: statusMsgId,
          text: `Eval error: ${err.message}`,
        });
      }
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
      text: `EXECUTING #${signalId} (${sig.symbol} ${sig.direction})...`,
    });

    try {
      const secrets = await getJson(kv, 'secrets', {});
      const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };

      if (sig.assetClass === 'deriv') {
        if (!secrets.DERIV_TOKEN) {
          throw new Error('Missing DERIV_TOKEN. Save it once via /setkey DERIV_TOKEN <your_deriv_token>');
        }
        const report = await executeDerivEdge(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, sig, params);
        sig.status = 'executed';
        await putJson(kv, 'signals', signals);
        await tgApi(token, 'sendMessage', {
          chat_id: chatId,
          text: `EXECUTION REPORT:\n${report}`,
        });
        return;
      }

      const activeAccts = Object.values(await getJson(kv, 'accounts', {})).filter((a) => a.active === 1);
      await dispatchGitHub(secrets.GH_PAT, secrets.GH_REPO, 'execute_multi', {
        chatId,
        signal: sig,
        params,
        accounts: activeAccts,
      });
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
      return new Response('Alpha Trading Desk Worker Active', { status: 200 });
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
};