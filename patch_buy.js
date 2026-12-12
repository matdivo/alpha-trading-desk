const fs = require('fs');

let code = fs.readFileSync('worker/index.js', 'utf8');

const execStart = code.indexOf('async function executeDerivEdge(');
const ghStart = code.indexOf('async function dispatchGitHub(');

if (execStart === -1 || ghStart === -1) {
  throw new Error('Could not locate executeDerivEdge in worker/index.js');
}

const updatedExec = `async function executeDerivEdge(derivToken, derivAppId, sig, params) {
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
    let mult = sig.symbol.startsWith('cry') ? 20 : desiredMult;
    try {
      const contractsRes = await sendAndWait({
        contracts_for: sig.symbol,
        currency: 'USD',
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
      mult = sig.symbol.startsWith('cry') ? 20 : 50;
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
        underlying_symbol: sig.symbol,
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

code = code.slice(0, execStart) + updatedExec + code.slice(ghStart);
fs.writeFileSync('worker/index.js', code, 'utf8');
console.log('Successfully updated buy parameters to use underlying_symbol!');