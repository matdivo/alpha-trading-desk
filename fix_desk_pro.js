const fs = require('fs');

let code = fs.readFileSync('worker/index.js', 'utf8');

// 1. Update QUANT_AUDITOR_SYSTEM with explicit institutional RSI pullback bands
const sysStart = code.indexOf('const QUANT_AUDITOR_SYSTEM =');
const sysEnd = code.indexOf('function getAssetPillar(');
if (sysStart === -1 || sysEnd === -1) {
  throw new Error('Could not locate QUANT_AUDITOR_SYSTEM in worker/index.js');
}

const newAuditorSystem = `const QUANT_AUDITOR_SYSTEM = [
  'You are an institutional quantitative risk auditor for Deriv multi-asset markets (Synthetics, Crypto, Forex, Commodities).',
  'The deterministic quant engine has ALREADY verified macro trend alignment and EMA-50 slope:',
  '- LONG (Bullish Pullback): last_close > ema_slow, ema_fast >= ema_slow, rising EMA50 slope, and RSI in the 28-48 dip-buying zone.',
  '- SHORT (Bearish Pullback): last_close < ema_slow, ema_fast <= ema_slow, falling EMA50 slope, and RSI in the 52-72 rally-selling zone.',
  'CRITICAL RULE: In a verified downtrend, RSI 52-72 is the REQUIRED bearish pullback entry zone (selling a relief bounce)—do NOT reject RSI 52-72 as upward momentum. In a verified uptrend, RSI 28-48 is the REQUIRED bullish pullback entry zone—do NOT reject RSI 28-48 as downward momentum.',
  'Approve clean trend-pullback setups with confidence >= 78. Veto ONLY if ADX < 19 (dead sideways chop) or RSI is at an extreme blow-off (> 76 for SHORT or < 24 for LONG). Return ONLY raw JSON.',
].join(' ');

`;

code = code.slice(0, sysStart) + newAuditorSystem + code.slice(sysEnd);

// 2. Upgrade executeDerivEdge with currency-aware contracts_for + automatic range self-healing retry
const execStart = code.indexOf('async function executeDerivEdge(');
const ghStart = code.indexOf('async function dispatchGitHub(');
if (execStart === -1 || ghStart === -1) {
  throw new Error('Could not locate executeDerivEdge in worker/index.js');
}

const upgradedExec = `async function executeDerivEdge(derivToken, derivAppId, sig, params) {
  return runDerivOtpSession(derivToken, derivAppId, async (sendAndWait) => {
    const balRes = await sendAndWait({ balance: 1 });
    const equity = Number(balRes.balance?.balance || 0);
    const stake = Number(Math.max(1.0, equity * (sig.riskPct / 100.0)).toFixed(2));
    const requestedEngine = String(sig.contractMode || params.deriv_contract_mode || 'multiplier').toLowerCase();
    const pillar = getAssetPillar(sig.symbol);

    // Query live Deriv contract specifications (authenticated session first, public WS fallback)
    let available = [];
    try {
      const contractsRes = await sendAndWait({ contracts_for: sig.symbol, currency: 'USD' });
      available = contractsRes.contracts_for?.available || [];
    } catch {
      available = [];
    }
    if (!available.length) {
      try {
        const pubRes = await openPublicWsBatch([{ contracts_for: sig.symbol, currency: 'USD' }]);
        available = pubRes[0]?.contracts_for?.available || [];
      } catch {
        available = [];
      }
    }

    const desiredOptType = sig.direction === 'LONG' ? 'CALL' : 'PUT';
    const optContract =
      available.find((c) => c.contract_type === desiredOptType) ||
      available.find((c) => c.contract_type === (sig.direction === 'LONG' ? 'CALLE' : 'PUTE'));

    // Engine A: Digital Options (when requested AND offered on symbol)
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

    // Engine B: Multipliers with smart asset defaults + self-healing range retry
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
      // Self-heal if Deriv specifies accepted multiplier list in the error message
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

code = code.slice(0, execStart) + upgradedExec + code.slice(ghStart);
fs.writeFileSync('worker/index.js', code, 'utf8');
console.log('Successfully upgraded worker/index.js with pullback zone rules & self-healing multipliers!');