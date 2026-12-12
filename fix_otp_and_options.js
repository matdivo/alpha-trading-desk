const fs = require('fs');

let code = fs.readFileSync('worker/index.js', 'utf8');

// 1. Upgrade OTP session handler with KV account_id caching + exponential backoff retry on HTTP 429
const otpStart = code.indexOf('async function getDerivOtpHttpUrl(');
const indStart = code.indexOf('function computeIndicators(');
if (otpStart === -1 || indStart === -1) {
  throw new Error('Could not locate OTP functions in worker/index.js');
}

const resilientOtpCode = `const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getDerivDemoAccountId(derivToken, derivAppId, kv = null) {
  if (kv) {
    const cachedId = await kv.get('DERIV_DEMO_ACCT_ID');
    if (cachedId) return cachedId;
  }

  const authHeaders = { Authorization: \`Bearer \${derivToken}\` };
  if (derivAppId) authHeaders['Deriv-App-ID'] = String(derivAppId).trim();

  const acctsRes = await fetch('https://api.derivws.com/trading/v1/options/accounts', { headers: authHeaders });
  const acctsJson = await acctsRes.json();
  if (!acctsRes.ok) {
    const errMsg = acctsJson.errors?.[0]?.message || JSON.stringify(acctsJson).slice(0, 180);
    throw new Error(\`Deriv Accounts API (\${acctsRes.status}): \${errMsg}\`);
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
      throw new Error(\`Auto-create Demo Account failed (\${createRes.status}): \${cErr}\`);
    }
    demoAcct = Array.isArray(createJson.data) ? createJson.data[0] : createJson.data;
  }

  const accountId = demoAcct?.account_id || demoAcct?.id;
  if (!accountId) throw new Error('Could not resolve Deriv Demo account_id.');
  if (kv) await kv.put('DERIV_DEMO_ACCT_ID', String(accountId));
  return String(accountId);
}

async function getDerivOtpHttpUrl(derivToken, derivAppId, kv = null) {
  const authHeaders = { Authorization: \`Bearer \${derivToken}\` };
  if (derivAppId) authHeaders['Deriv-App-ID'] = String(derivAppId).trim();
  const accountId = await getDerivDemoAccountId(derivToken, derivAppId, kv);

  const otpRes = await fetch(\`https://api.derivws.com/trading/v1/options/accounts/\${accountId}/otp\`, {
    method: 'POST',
    headers: authHeaders,
  });
  const otpJson = await otpRes.json();
  if (!otpRes.ok || !otpJson.data?.url) {
    if (otpRes.status === 404 && kv) await kv.delete('DERIV_DEMO_ACCT_ID');
    const errMsg = otpJson.errors?.[0]?.message || JSON.stringify(otpJson).slice(0, 180);
    throw new Error(\`Deriv OTP API (\${otpRes.status}): \${errMsg}\`);
  }
  return otpJson.data.url.replace(/^wss:\\/\\//i, 'https://');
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
      lastErr = new Error(\`HTTP \${resp.status} from Deriv OTP WebSocket\`);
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

`;

code = code.slice(0, otpStart) + resilientOtpCode + code.slice(indStart);

// 2. Fix contracts_for request (remove deprecated currency param) so CALL/PUT Options execute natively
const execStart = code.indexOf('async function executeDerivEdge(');
const ghStart = code.indexOf('async function dispatchGitHub(');
if (execStart === -1 || ghStart === -1) {
  throw new Error('Could not locate executeDerivEdge in worker/index.js');
}

const cleanExecCode = `async function executeDerivEdge(derivToken, derivAppId, sig, params, kv = null) {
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
        \`[DERIV \${pillar} OPTIONS] Opened \${optContract.contract_type} \${sig.symbol} (\${durSpec.label})\`,
        \`Equity: $\${equity.toFixed(2)} | Stake: $\${stake} | Max Payout: $\${payout.toFixed(2)} | Contract #\${buyRes.buy?.contract_id}\`,
      ].join('\\n');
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
      const rangeMatch = String(buyErr.message || '').match(/Accepts\\s+([0-9,\\s]+)/i);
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
      \`[DERIV \${pillar} MULTIPLIER] Opened \${contractType} \${sig.symbol}\${fallbackNote}\`,
      \`Equity: $\${equity.toFixed(2)} | Stake: $\${stake} (x\${chosenMult}) | SL: -$\${slDollars} / TP: +$\${tpDollars} | Contract #\${buyRes.buy?.contract_id}\`,
    ].join('\\n');
  });
}

`;

code = code.slice(0, execStart) + cleanExecCode + code.slice(ghStart);

// 3. Pass kv into executeDerivEdge calls so account_id caching is active everywhere
code = code.replace(
  /executeDerivEdge\(secrets\.DERIV_TOKEN, secrets\.DERIV_APP_ID, saved, params\)/g,
  'executeDerivEdge(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, saved, params, kv)'
);
code = code.replace(
  /executeDerivEdge\(secrets\.DERIV_TOKEN, secrets\.DERIV_APP_ID, sig, params\)/g,
  'executeDerivEdge(secrets.DERIV_TOKEN, secrets.DERIV_APP_ID, sig, params, kv)'
);

fs.writeFileSync('worker/index.js', code, 'utf8');
console.log('Successfully updated worker/index.js with clean contracts_for & 429 retry!');