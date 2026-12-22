const fs = require('fs');

let code = fs.readFileSync('worker/index.js', 'utf8');

// 1. Upgrade DEFAULT_PARAMS with Hedge-Fund Precision & Exposure Controls
const defStart = code.indexOf('const DEFAULT_PARAMS =');
const epStart = code.indexOf('const DERIV_PUBLIC_ENDPOINTS =');
if (defStart === -1 || epStart === -1) {
  throw new Error('Could not locate DEFAULT_PARAMS in worker/index.js');
}

const upgradedDefaults = `const DEFAULT_PARAMS = {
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

`;

code = code.slice(0, defStart) + upgradedDefaults + code.slice(epStart);

// 2. Upgrade executeDerivEdge (KV spec cache + exposure ceiling) & manageOpenPositions (breakeven ratchet)
const execStart = code.indexOf('async function executeDerivEdge(');
const ghStart = code.indexOf('async function dispatchGitHub(');
if (execStart === -1 || ghStart === -1) {
  throw new Error('Could not locate executeDerivEdge / dispatchGitHub in worker/index.js');
}

const precisionExecAndManage = `async function getCachedContractsFor(sendAndWait, symbol, kv = null) {
  const cacheKey = \`SPEC_\${symbol}\`;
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
      throw new Error(\`Exposure Guard: \${openContracts.length}/\${maxOpen} open contracts active.\`);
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
          throw new Error(\`Daily Drawdown Circuit Breaker Active: -\${ddPct.toFixed(2)}% >= \${maxDd}% limit.\`);
        }
      }
    }

    // Enforce total portfolio exposure ceiling across all open contracts
    const currentOpenStake = openContracts.reduce((sum, c) => sum + Number(c.buy_price || 0), 0);
    const maxExposurePct = Number(params.max_total_exposure_pct || 10.5);
    const maxTotalDollars = equity * (maxExposurePct / 100.0);
    const remainingBudget = Math.max(0, maxTotalDollars - currentOpenStake);

    if (remainingBudget < 1.0) {
      throw new Error(\`Portfolio Exposure Ceiling Reached: $\${currentOpenStake.toFixed(2)} / $\${maxTotalDollars.toFixed(2)} (\${maxExposurePct}%).\`);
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
        \`[DERIV \${pillar} OPTIONS] Opened \${optContract.contract_type} \${sig.symbol} (\${durSpec.label})\`,
        \`Equity: $\${equity.toFixed(2)} | Stake: $\${stake} | Max Payout: $\${payout.toFixed(2)} | Contract #\${buyRes.buy?.contract_id}\`,
      ].join('\\n');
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
        logs.push(\`PROFIT HARVESTED: Closed #\${cid} \${poc.underlying} at +$\${profit.toFixed(2)} (>= \${harvestRr}R)\`);
        continue;
      }

      // 2. Breakeven + Trailing Ratchet: once peak hit >= 1.0R, never let it turn red
      if (slDollar > 0 && peakProfit >= slDollar * beLockRr && profit <= slDollar * 0.15) {
        await sendAndWait({ sell: cid, price: 0 });
        delete peaks[cidKey];
        riskState.consecutiveLosses = 0;
        riskState.harvestedProfit = Number(((riskState.harvestedProfit || 0) + Math.max(0, profit)).toFixed(2));
        logs.push(\`BREAKEVEN RATCHET: Protected #\${cid} \${poc.underlying} at +$\${profit.toFixed(2)} after +$\${peakProfit.toFixed(2)} peak\`);
        continue;
      }

      // 3. Precision Loss-Shortener: cut at -45% of stake or 12h stalled underwater
      const lossPctOfStake = buyPrice > 0 && profit < 0 ? (Math.abs(profit) / buyPrice) * 100 : 0;
      if (lossPctOfStake >= earlyCutPct || (ageHours >= 12 && profit < 0)) {
        await sendAndWait({ sell: cid, price: 0 });
        delete peaks[cidKey];
        riskState.consecutiveLosses = Number(riskState.consecutiveLosses || 0) + 1;
        riskState.lossesShortened = Number(riskState.lossesShortened || 0) + 1;
        logs.push(\`LOSS SHORTENED: Cut #\${cid} \${poc.underlying} at -$\${Math.abs(profit).toFixed(2)} (\${lossPctOfStake.toFixed(0)}% of stake | \${ageHours.toFixed(1)}h)\`);
      }
    }
    return logs;
  });

  await putJson(kv, 'risk_state', riskState);
  await putJson(kv, 'contract_peaks', peaks);

  if (actions.length > 0) {
    await tgApi(token, 'sendMessage', {
      chat_id: chatId,
      text: \`HEDGE-FUND PRECISION POSITION REPORT:\\n\` + actions.join('\\n'),
    });
  } else if (notifyIfQuiet) {
    await tgApi(token, 'sendMessage', {
      chat_id: chatId,
      text: \`PRECISION POSITION CHECK: All open contracts healthy (Cut-Loss: -\${earlyCutPct}% | BE Ratchet: +\${beLockRr}R | Harvest: +\${harvestRr}R).\`,
    });
  }
}

`;

code = code.slice(0, execStart) + precisionExecAndManage + code.slice(ghStart);

// 3. Add /precision one-tap command in handleMessage
const manageAnchor = "if (text === '/manage') {";
if (!code.includes(manageAnchor)) {
  throw new Error("Could not locate /manage command in worker/index.js");
}

const precisionCmd = `if (text === '/precision') {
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
        ].join('\\n'),
      });
      return;
    }

    `;

code = code.replace(manageAnchor, precisionCmd + manageAnchor);
fs.writeFileSync('worker/index.js', code, 'utf8');
console.log('Successfully upgraded worker/index.js with Hedge-Fund Precision Engine!');