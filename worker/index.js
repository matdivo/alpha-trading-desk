const DEFAULT_PARAMS = {
  risk_pct: '1.5',
  prop_risk_pct: '0.6',
  prop_max_daily_dd_pct: '3.0',
  min_rr: '2.4',
  min_confidence: '76',
  sweep_ratio: '0.50',
  auto_execute: 'false',
  gemini_model: 'gemini-3.5-flash-lite',
  ema_fast: '50',
  ema_slow: '200',
  rsi_long_max: '42',
  rsi_short_min: '58',
  deriv_multiplier: '50',
};

const ANALYST_SYSTEM =
  'You are an institutional quantitative market-structure analyst for Binance Crypto Futures, Deriv Synthetic/Forex Multipliers, and Prop Firm MT5 markets. Analyze ONLY the verified indicator telemetry provided. NEVER invent prices. Default to NO_TRADE if RSI is neutral (43-57) or ema_fast opposes ema_slow. LONG: requires last_close > ema_slow and ema_fast >= ema_slow; entry near last_close, stop_loss = 1.3x to 2.1x atr14 below entry, take_profit >= 2.4x stop distance above entry. SHORT: requires last_close < ema_slow and ema_fast <= ema_slow; entry near last_close, stop_loss = 1.3x to 2.1x atr14 above entry, take_profit >= 2.4x stop distance below entry. Return ONLY raw JSON.';

const RISK_OFFICER_SYSTEM =
  'You are an adversarial Risk Officer protecting both personal compounding accounts and strict Prop Firm drawdown rules. VETO any proposal if: (1) Reward-to-Risk ratio < min_rr; (2) Stop distance is < 1.0x atr14 or > 2.4x atr14; (3) Direction opposes ema_slow trend (LONG requires last_close > ema_slow; SHORT requires last_close < ema_slow); (4) Chasing exhaustion (LONG with rsi14 > 68 or SHORT with rsi14 < 32). Output ONLY raw JSON.';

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

async function callGemini(geminiKey, modelName, systemPrompt, userPrompt) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`,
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
  if (!res.ok) {
    const msg = data.error?.message || JSON.stringify(data).slice(0, 200);
    throw new Error(`Gemini HTTP ${res.status}: ${msg}`);
  }
  return extractJson(data.candidates?.[0]?.content?.parts?.[0]?.text || '');
}

async function evaluateSetup(snapshot, params, geminiKey, claudeKey) {
  const minConf = Number(params.min_confidence || 76);
  const minRr = Number(params.min_rr || 2.4);
  const geminiModel = params.gemini_model || 'gemini-3.5-flash-lite';
  const baseRisk =
    snapshot.asset_class === 'propfirm'
      ? Number(params.prop_risk_pct || 0.6)
      : Number(params.risk_pct || 1.5);

  const proposal = await callGemini(
    geminiKey,
    geminiModel,
    ANALYST_SYSTEM,
    `Snapshot: ${JSON.stringify(snapshot)}\nReturn ONLY JSON: {"bias":"LONG"|"SHORT"|"NO_TRADE","entry":number,"stop_loss":number,"take_profit":number,"confidence":number,"thesis":"2 concise sentences"}`
  );

  if (proposal.bias === 'NO_TRADE' || Number(proposal.confidence) < minConf) {
    return { approved: false, reason: `Analyst filtered (${proposal.confidence}%): ${proposal.thesis}` };
  }

  const auditPrompt = `Min R:R: ${minRr}\nSnapshot: ${JSON.stringify(snapshot)}\nProposal: ${JSON.stringify(proposal)}\nReturn ONLY JSON: {"veto":boolean,"rr_ratio":number,"stop_atr_mult":number,"verdict":"1-2 sentences"}`;

  let audit;
  let auditorTag;

  if (claudeKey) {
    auditorTag = 'Claude';
    const cRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': claudeKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 500,
        system: RISK_OFFICER_SYSTEM,
        messages: [{ role: 'user', content: auditPrompt }],
      }),
    });
    const cData = await cRes.json();
    if (!cRes.ok) throw new Error(`Claude HTTP ${cRes.status}: ${JSON.stringify(cData).slice(0, 200)}`);
    audit = extractJson(cData.content?.[0]?.text || '');
  } else {
    auditorTag = 'Gemini-Risk';
    audit = await callGemini(geminiKey, geminiModel, RISK_OFFICER_SYSTEM, auditPrompt);
  }

  if (audit.veto || Number(audit.rr_ratio) < minRr) {
    return { approved: false, reason: `${auditorTag} VETO (R:R ${audit.rr_ratio}): ${audit.verdict}` };
  }

  return {
    approved: true,
    direction: proposal.bias,
    entry: Number(proposal.entry),
    stopLoss: Number(proposal.stop_loss),
    takeProfit: Number(proposal.take_profit),
    riskPct: baseRisk,
    reasoning: `${proposal.thesis} | ${auditorTag} Audit (R:R ${audit.rr_ratio}, ${audit.stop_atr_mult}x ATR): ${audit.verdict}`,
  };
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
          '/setkey <NAME> <VAL> — GEMINI_KEY, CLAUDE_KEY, GH_PAT, GH_REPO',
          '/setparam <PARAM> <VAL> — risk_pct, prop_risk_pct, min_rr, min_confidence, sweep_ratio, auto_execute',
          '/params — View live settings',
          '/addaccount <KEY> <binance|deriv|propfirm> <HWM>',
          '/toggleaccount <KEY> <1|0> — Enable or pause an account',
          '/accounts — List accounts & High-Water Marks',
          '/updatehwm <KEY> <NEW_HWM> <SWEPT_ADD>',
          '/scan — Scan Binance, Deriv & Prop Firm markets now',
          '/sweep — Run 50/50 High-Water Mark profit sweep',
          '/trades — View recent signals',
          '/kill — EMERGENCY FLATTEN all positions across all 3 brokers',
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
      if (keyName === 'GEMINI_KEY' && !(val.startsWith('AQ.') || val.startsWith('AIza'))) {
        await tgApi(token, 'sendMessage', {
          chat_id: chatId,
          text: 'WARNING: Google AI Studio keys start with "AIzaSy...". Keys starting with "AQ." are Google Cloud keys and will fail. Get a free AIzaSy key at https://aistudio.google.com/apikey',
        });
        return;
      }
      const secrets = await getJson(kv, 'secrets', {});
      secrets[keyName] = val;
      await putJson(kv, 'secrets', secrets);
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: keyName === 'GH_REPO' ? `Saved GH_REPO = ${val}` : `Saved ${keyName}.`,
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

    if (text === '/scan' || text === '/sweep' || text === '/kill') {
      const modeMap = { '/scan': 'scan_now', '/sweep': 'sweep_profits', '/kill': 'kill_all' };
      const secrets = await getJson(kv, 'secrets', {});
      if (!secrets.GH_PAT || !secrets.GH_REPO) {
        await tgApi(token, 'sendMessage', {
          chat_id: chatId,
          text: 'Missing GH_PAT or GH_REPO. Run /setkey GH_PAT <token> and /setkey GH_REPO matdivo/alpha-trading-desk',
        });
        return;
      }
      const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
      const activeAccts = Object.values(await getJson(kv, 'accounts', {})).filter((a) => a.active === 1);
      await dispatchGitHub(secrets.GH_PAT, secrets.GH_REPO, modeMap[text], {
        chatId,
        params,
        accounts: activeAccts,
      });
      await tgApi(token, 'sendMessage', {
        chat_id: chatId,
        text: `Dispatched [${modeMap[text]}] to GitHub Actions (${normalizeRepo(secrets.GH_REPO)}).`,
      });
      return;
    }

    if (text.startsWith('/eval ')) {
      const sent = await tgApi(token, 'sendMessage', { chat_id: chatId, text: 'Auditing setup with Gemini AI...' });
      const statusMsgId = sent.result?.message_id;
      try {
        const snapshot = JSON.parse(text.slice(6));
        const secrets = await getJson(kv, 'secrets', {});
        if (!secrets.GEMINI_KEY) throw new Error('Missing GEMINI_KEY. Set with /setkey GEMINI_KEY AIzaSy...');
        const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
        const activeAccts = Object.values(await getJson(kv, 'accounts', {})).filter((a) => a.active === 1);

        const decision = await evaluateSetup(snapshot, params, secrets.GEMINI_KEY, secrets.CLAUDE_KEY);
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

        if (params.auto_execute === 'true') {
          await dispatchGitHub(secrets.GH_PAT, secrets.GH_REPO, 'execute_multi', {
            chatId,
            signal: saved,
            params,
            accounts: activeAccts,
          });
          await tgApi(token, 'editMessageText', {
            chat_id: chatId,
            message_id: statusMsgId,
            text: `AUTO-EXECUTING #${saved.id}: ${saved.symbol} ${saved.direction}\n${saved.reasoning}`,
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
      text: `ROUTING #${signalId} (${sig.symbol} ${sig.direction}) to ${sig.assetClass.toUpperCase()} accounts...`,
    });

    try {
      const secrets = await getJson(kv, 'secrets', {});
      const params = { ...DEFAULT_PARAMS, ...(await getJson(kv, 'params', {})) };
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
      await tgApi(token, 'sendMessage', { chat_id: chatId, text: `Dispatch error: ${err.message}` });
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