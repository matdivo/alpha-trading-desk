const fs = require('fs');

let code = fs.readFileSync('worker/index.js', 'utf8');

// 1. Clean WebSocket upgrade headers in openWsSession (remove spoofed Origin)
const wsStart = code.indexOf('async function openWsSession(');
const otpStart = code.indexOf('async function getDerivOtpWsUrl(');
if (wsStart === -1 || otpStart === -1) {
  throw new Error('Could not locate openWsSession in worker/index.js');
}

const cleanOpenWs = `async function openWsSession(wsUrl, requestsList, authorizeToken = null) {
  const resp = await fetch(wsUrl, {
    headers: { Upgrade: 'websocket' },
  });
  const ws = resp.webSocket;
  if (!ws) {
    throw new Error(\`HTTP \${resp.status} from \${wsUrl}\`);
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

`;

code = code.slice(0, wsStart) + cleanOpenWs + code.slice(otpStart);

// 2. Consolidate executeDerivEdge onto ONE single OTP + ONE single WebSocket session
const execStart = code.indexOf('async function executeDerivEdge(');
const ghStart = code.indexOf('async function dispatchGitHub(');
if (execStart === -1 || ghStart === -1) {
  throw new Error('Could not locate executeDerivEdge in worker/index.js');
}

const singleSocketExec = `async function executeDerivEdge(derivToken, derivAppId, sig, params) {
  const otpHttpUrl = await getDerivOtpWsUrl(derivToken, derivAppId);
  const resp = await fetch(otpHttpUrl, {
    headers: { Upgrade: 'websocket' },
  });
  const ws = resp.webSocket;
  if (!ws) {
    throw new Error(\`HTTP \${resp.status} from \${otpHttpUrl}\`);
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

    return \`[DERIV_DEMO] Opened \${contractType} \${sig.symbol} | Equity: $\${equity.toFixed(2)} | Stake: $\${stake} (x\${mult}) | SL: -$\${slDollars} / TP: +$\${tpDollars} | Contract #\${buyRes.buy?.contract_id}\`;
  } finally {
    try {
      ws.close();
    } catch {}
  }
}

`;

code = code.slice(0, execStart) + singleSocketExec + code.slice(ghStart);
fs.writeFileSync('worker/index.js', code, 'utf8');
console.log('Successfully updated worker/index.js to single-socket OTP execution!');