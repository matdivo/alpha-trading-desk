const fs = require('fs');
const path = require('path');
const readline = require('readline');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

rl.question('Enter your numeric Telegram ID (from @userinfobot): ', (rawId) => {
  const adminId = rawId.replace(/\D/g, '');
  if (!adminId) {
    console.error('Error: Numeric Telegram ID is required. Run node init_project.js again.');
    rl.close();
    process.exit(1);
  }

  const files = {
    '.gitignore': [
      'node_modules/',
      '__pycache__/',
      '*.pyc',
      '*.db',
      '.env',
      'init_project.js',
    ].join('\n'),

    'package.json': JSON.stringify(
      {
        name: 'alpha-trading-desk',
        version: '1.0.0',
        private: true,
        scripts: {
          login: 'npx tgcloud login',
          push: 'npx tgcloud push',
          migrate: 'npx tgcloud migrate',
        },
      },
      null,
      2
    ),

    'tgcloud.jsonc': '{\n  "name": "alpha-trading-desk",\n  "src": "tgcloud"\n}\n',

    'requirements.txt': [
      'ccxt>=4.6.0',
      'pandas>=2.2.0',
      'numpy>=1.26.0',
      'requests>=2.31.0',
      'websocket-client>=1.7.0',
    ].join('\n'),

    'tgcloud/schema.js': `import { table, integer, text, real } from 'sdk/db';

export const secrets = table('secrets', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const botConfig = table('bot_config', {
  param: text('param').primaryKey(),
  value: text('value').notNull(),
});

export const accounts = table('accounts', {
  accountKey: text('account_key').primaryKey(),
  assetClass: text('asset_class').notNull(),
  highWaterMark: real('high_water_mark').notNull(),
  totalSwept: real('total_swept').notNull().default(0),
  active: integer('active').notNull().default(1),
});

export const signals = table('signals', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  assetClass: text('asset_class').notNull(),
  symbol: text('symbol').notNull(),
  direction: text('direction').notNull(),
  entryPrice: real('entry_price').notNull(),
  stopLoss: real('stop_loss').notNull(),
  takeProfit: real('take_profit').notNull(),
  riskPct: real('risk_pct').notNull(),
  reasoning: text('reasoning').notNull(),
  status: text('status').notNull().default('pending'),
  createdAt: integer('created_at').notNull(),
});
`,

    'tgcloud/lib/http.js': `import { fetch } from 'sdk';

export async function fetchJsonWithRetry(url, options = {}, retries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, options);
      const rawText = await res.text();
      if (!res.ok) {
        if ((res.status === 429 || res.status >= 500) && attempt < retries) {
          await new Promise((r) => setTimeout(r, 800 * attempt));
          continue;
        }
        throw new Error(\`HTTP \${res.status}: \${rawText.slice(0, 280)}\`);
      }
      return rawText ? JSON.parse(rawText) : {};
    } catch (err) {
      lastError = err;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
  throw lastError;
}
`,

    'tgcloud/lib/config.js': `import { db } from 'sdk';
import { eq } from 'sdk/db';
import { secrets, botConfig } from 'schema';

export const DEFAULT_PARAMS = {
  risk_pct: '1.5',
  prop_risk_pct: '0.6',
  prop_max_daily_dd_pct: '3.0',
  min_rr: '2.4',
  min_confidence: '76',
  sweep_ratio: '0.50',
  auto_execute: 'false',
  gemini_model: 'gemini-2.5-flash',
  ema_fast: '50',
  ema_slow: '200',
  rsi_long_max: '40',
  rsi_short_min: '60',
  deriv_multiplier: '50',
};

export async function setSecret(key, value) {
  await db
    .insert(secrets)
    .values({ key, value })
    .onConflictDoUpdate({ target: secrets.key, set: { value } })
    .run();
}

export async function getSecret(key) {
  const row = await db.select().from(secrets).where(eq(secrets.key, key)).get();
  if (!row) throw new Error(\`Missing secret: \${key}. Set with /setkey \${key} <value>\`);
  return row.value;
}

export async function setParam(param, value) {
  await db
    .insert(botConfig)
    .values({ param, value: String(value) })
    .onConflictDoUpdate({ target: botConfig.param, set: { value: String(value) } })
    .run();
}

export async function getAllParams() {
  const rows = await db.select().from(botConfig).all();
  const merged = { ...DEFAULT_PARAMS };
  for (const r of rows) merged[r.param] = r.value;
  return merged;
}
`,

    'tgcloud/lib/consensus.js': `import { db } from 'sdk';
import { eq } from 'sdk/db';
import { secrets } from 'schema';
import { fetchJsonWithRetry } from 'lib/http';

const ANALYST_SYSTEM = 'You are an institutional quantitative market-structure analyst for Binance Crypto Futures, Deriv Synthetic/Forex Multipliers, and Prop Firm MT5 markets. Analyze ONLY the verified indicator telemetry provided. NEVER invent prices. Default to NO_TRADE if RSI is neutral (41-59) or price is chopping across ema_slow. LONG: entry near last_close, stop_loss = 1.3x to 2.1x atr14 below entry, take_profit >= 2.4x stop distance above entry. SHORT: entry near last_close, stop_loss = 1.3x to 2.1x atr14 above entry, take_profit >= 2.4x stop distance below entry. Return ONLY raw JSON.';

const RISK_OFFICER_SYSTEM = 'You are an adversarial Risk Officer protecting both personal compounding accounts and strict Prop Firm drawdown rules. VETO any proposal if: (1) Reward-to-Risk ratio < min_rr; (2) Stop distance is < 1.0x atr14 or > 2.4x atr14; (3) Direction opposes ema_slow trend (LONG requires last_close > ema_slow; SHORT requires last_close < ema_slow); (4) Chasing exhaustion (LONG with rsi14 > 68 or SHORT with rsi14 < 32). Output ONLY raw JSON.';

function extractJson(text) {
  const clean = text.replace(/\`\`\`json\\s*/gi, '').replace(/\`\`\`\\s*/g, '').trim();
  const s = clean.indexOf('{');
  const e = clean.lastIndexOf('}');
  if (s === -1 || e === -1) throw new Error('Invalid JSON from AI');
  return JSON.parse(clean.slice(s, e + 1));
}

async function getOptionalSecret(key) {
  const row = await db.select().from(secrets).where(eq(secrets.key, key)).get();
  return row ? row.value : null;
}

async function callGemini(geminiKey, modelName, systemPrompt, userPrompt) {
  const res = await fetchJsonWithRetry(
    \`https://generativelanguage.googleapis.com/v1beta/models/\${modelName}:generateContent\`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ parts: [{ text: userPrompt }] }],
      }),
    }
  );
  return extractJson(res.candidates?.[0]?.content?.parts?.[0]?.text || '');
}

export async function evaluateSetup(snapshot, params, geminiKey) {
  const minConf = Number(params.min_confidence || 76);
  const minRr = Number(params.min_rr || 2.4);
  const geminiModel = params.gemini_model || 'gemini-2.5-flash';
  const baseRisk = snapshot.asset_class === 'propfirm'
    ? Number(params.prop_risk_pct || 0.6)
    : Number(params.risk_pct || 1.5);

  const proposal = await callGemini(
    geminiKey,
    geminiModel,
    ANALYST_SYSTEM,
    \`Snapshot: \${JSON.stringify(snapshot)}\\nReturn ONLY JSON: {"bias":"LONG"|"SHORT"|"NO_TRADE","entry":number,"stop_loss":number,"take_profit":number,"confidence":number,"thesis":"2 concise sentences"}\`
  );

  if (proposal.bias === 'NO_TRADE' || Number(proposal.confidence) < minConf) {
    return { approved: false, reason: \`Analyst filtered (\${proposal.confidence}%): \${proposal.thesis}\` };
  }

  const claudeKey = await getOptionalSecret('CLAUDE_KEY');
  const auditPrompt = \`Min R:R: \${minRr}\\nSnapshot: \${JSON.stringify(snapshot)}\\nProposal: \${JSON.stringify(proposal)}\\nReturn ONLY JSON: {"veto":boolean,"rr_ratio":number,"stop_atr_mult":number,"verdict":"1-2 sentences"}\`;

  let audit;
  let auditorTag;

  if (claudeKey) {
    auditorTag = 'Claude';
    const cRes = await fetchJsonWithRetry('https://api.anthropic.com/v1/messages', {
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
    audit = extractJson(cRes.content?.[0]?.text || '');
  } else {
    auditorTag = 'Gemini-Risk';
    audit = await callGemini(geminiKey, geminiModel, RISK_OFFICER_SYSTEM, auditPrompt);
  }

  if (audit.veto || Number(audit.rr_ratio) < minRr) {
    return { approved: false, reason: \`\${auditorTag} VETO (R:R \${audit.rr_ratio}): \${audit.verdict}\` };
  }

  return {
    approved: true,
    direction: proposal.bias,
    entry: Number(proposal.entry),
    stopLoss: Number(proposal.stop_loss),
    takeProfit: Number(proposal.take_profit),
    riskPct: baseRisk,
    reasoning: \`\${proposal.thesis} | \${auditorTag} Audit (R:R \${audit.rr_ratio}, \${audit.stop_atr_mult}x ATR): \${audit.verdict}\`,
  };
}
`,

    'tgcloud/lib/github.js': `import { fetchJsonWithRetry } from 'lib/http';

export async function dispatchWorker({ ghPat, ghRepo, mode, payload }) {
  const url = \`https://api.github.com/repos/\${ghRepo}/actions/workflows/trade_runner.yml/dispatches\`;
  await fetchJsonWithRetry(url, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: \`Bearer \${ghPat}\`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ref: 'main',
      inputs: {
        mode,
        payload_json: JSON.stringify(payload || {}),
      },
    }),
  });
}
`,

    'tgcloud/handlers/message.js': `import { api, db } from 'sdk';
import { eq, desc } from 'sdk/db';
import { accounts, signals } from 'schema';
import { setSecret, getSecret, setParam, getAllParams } from 'lib/config';
import { evaluateSetup } from 'lib/consensus';
import { dispatchWorker } from 'lib/github';

const ADMIN_ID = ${adminId};

export default async function (message) {
  if (!message || !message.text || message.from?.id !== ADMIN_ID) return;
  const chatId = message.chat.id;
  const text = message.text.trim();

  if (text === '/start' || text === '/help') {
    await api.sendMessage({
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
      ].join('\\n'),
    });
    return;
  }

  if (text.startsWith('/setkey ')) {
    const [, k, ...v] = text.split(/\\s+/);
    if (!k || !v.length) return;
    await setSecret(k.toUpperCase(), v.join(' '));
    await api.sendMessage({ chat_id: chatId, text: \`Saved \${k.toUpperCase()}.\` });
    return;
  }

  if (text.startsWith('/setparam ')) {
    const [, p, val] = text.split(/\\s+/);
    if (!p || val === undefined) return;
    await setParam(p.toLowerCase(), val);
    await api.sendMessage({ chat_id: chatId, text: \`Updated \${p.toLowerCase()} = \${val}\` });
    return;
  }

  if (text === '/params') {
    const params = await getAllParams();
    await api.sendMessage({
      chat_id: chatId,
      text: 'LIVE PARAMETERS:\\n' + Object.entries(params).map(([k, v]) => \`\${k}: \${v}\`).join('\\n'),
    });
    return;
  }

  if (text.startsWith('/addaccount ')) {
    const [, acctKey, assetClass, hwmStr] = text.split(/\\s+/);
    const hwm = Number(hwmStr);
    if (!acctKey || !assetClass || Number.isNaN(hwm)) return;
    await db
      .insert(accounts)
      .values({
        accountKey: acctKey.toUpperCase(),
        assetClass: assetClass.toLowerCase(),
        highWaterMark: hwm,
        totalSwept: 0,
        active: 1,
      })
      .onConflictDoUpdate({
        target: accounts.accountKey,
        set: { assetClass: assetClass.toLowerCase(), highWaterMark: hwm, active: 1 },
      })
      .run();
    await api.sendMessage({ chat_id: chatId, text: \`Registered \${acctKey.toUpperCase()} (\${assetClass}) | HWM: $\${hwm.toFixed(2)}\` });
    return;
  }

  if (text.startsWith('/toggleaccount ')) {
    const [, acctKey, flagStr] = text.split(/\\s+/);
    if (!acctKey) return;
    const flag = Number(flagStr) === 1 ? 1 : 0;
    await db
      .update(accounts)
      .set({ active: flag })
      .where(eq(accounts.accountKey, acctKey.toUpperCase()))
      .run();
    await api.sendMessage({
      chat_id: chatId,
      text: \`Account \${acctKey.toUpperCase()} set to \${flag === 1 ? 'ACTIVE' : 'PAUSED'}.\`,
    });
    return;
  }

  if (text === '/accounts') {
    const rows = await db.select().from(accounts).all();
    if (!rows.length) {
      await api.sendMessage({ chat_id: chatId, text: 'No accounts registered yet.' });
      return;
    }
    const list = rows
      .map((a) => \`\${a.active ? '[ON]' : '[OFF]'} \${a.accountKey} [\${a.assetClass}] | HWM: $\${a.highWaterMark.toFixed(2)} | Swept: $\${a.totalSwept.toFixed(2)}\`)
      .join('\\n');
    await api.sendMessage({ chat_id: chatId, text: list });
    return;
  }

  if (text.startsWith('/updatehwm ')) {
    const [, acctKey, newHwm, sweptAdd] = text.split(/\\s+/);
    const existing = await db.select().from(accounts).where(eq(accounts.accountKey, acctKey.toUpperCase())).get();
    if (!existing) return;
    await db
      .update(accounts)
      .set({
        highWaterMark: Number(newHwm),
        totalSwept: existing.totalSwept + Number(sweptAdd || 0),
      })
      .where(eq(accounts.accountKey, acctKey.toUpperCase()))
      .run();
    await api.sendMessage({ chat_id: chatId, text: \`Locked \${acctKey.toUpperCase()} HWM -> $\${Number(newHwm).toFixed(2)}\` });
    return;
  }

  if (text === '/trades') {
    const rows = await db.select().from(signals).orderBy(desc(signals.id)).limit(6).all();
    if (!rows.length) {
      await api.sendMessage({ chat_id: chatId, text: 'No signals logged yet.' });
      return;
    }
    await api.sendMessage({
      chat_id: chatId,
      text: rows.map((r) => \`#\${r.id} [\${r.status.toUpperCase()}] \${r.symbol} \${r.direction} @ \${r.entryPrice}\`).join('\\n'),
    });
    return;
  }

  if (text === '/scan' || text === '/sweep' || text === '/kill') {
    const modeMap = { '/scan': 'scan_now', '/sweep': 'sweep_profits', '/kill': 'kill_all' };
    const [ghPat, ghRepo, params, accts] = await Promise.all([
      getSecret('GH_PAT'),
      getSecret('GH_REPO'),
      getAllParams(),
      db.select().from(accounts).where(eq(accounts.active, 1)).all(),
    ]);
    await dispatchWorker({
      ghPat,
      ghRepo,
      mode: modeMap[text],
      payload: { chatId, params, accounts: accts },
    });
    await api.sendMessage({ chat_id: chatId, text: \`Dispatched [\${modeMap[text]}] to GitHub Actions cloud worker.\` });
    return;
  }

  if (text.startsWith('/eval ')) {
    const statusMsg = await api.sendMessage({ chat_id: chatId, text: 'Auditing setup with Gemini AI...' });
    try {
      const snapshot = JSON.parse(text.slice(6));
      const [geminiKey, params, accts] = await Promise.all([
        getSecret('GEMINI_KEY'),
        getAllParams(),
        db.select().from(accounts).where(eq(accounts.active, 1)).all(),
      ]);

      const decision = await evaluateSetup(snapshot, params, geminiKey);
      if (!decision.approved) {
        await api.editMessageText({
          chat_id: chatId,
          message_id: statusMsg.message_id,
          text: \`FILTERED:\\n\${decision.reason}\`,
        });
        return;
      }

      const [saved] = await db
        .insert(signals)
        .values({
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
        })
        .returning()
        .run();

      if (params.auto_execute === 'true') {
        const [ghPat, ghRepo] = await Promise.all([getSecret('GH_PAT'), getSecret('GH_REPO')]);
        await dispatchWorker({
          ghPat,
          ghRepo,
          mode: 'execute_multi',
          payload: { chatId, signal: saved, params, accounts: accts },
        });
        await api.editMessageText({
          chat_id: chatId,
          message_id: statusMsg.message_id,
          text: \`AUTO-EXECUTING #\${saved.id}: \${saved.symbol} \${saved.direction}\\n\${saved.reasoning}\`,
        });
        return;
      }

      await api.editMessageText({
        chat_id: chatId,
        message_id: statusMsg.message_id,
        text: [
          \`SIGNAL #\${saved.id} APPROVED (\${saved.assetClass.toUpperCase()})\`,
          \`\${saved.symbol} \${saved.direction} | Risk: \${saved.riskPct}%\`,
          \`Entry: \${saved.entryPrice} | SL: \${saved.stopLoss} | TP: \${saved.takeProfit}\`,
          \`\`,
          saved.reasoning,
        ].join('\\n'),
        reply_markup: {
          inline_keyboard: [
            [
              { text: 'Execute Across Accounts', callback_data: \`exec:\${saved.id}\` },
              { text: 'Reject', callback_data: \`rej:\${saved.id}\` },
            ],
          ],
        },
      });
    } catch (err) {
      await api.editMessageText({
        chat_id: chatId,
        message_id: statusMsg.message_id,
        text: \`Eval error: \${err.message}\`,
      });
    }
  }
}
`,

    'tgcloud/handlers/callback_query.js': `import { api, db } from 'sdk';
import { eq } from 'sdk/db';
import { signals, accounts } from 'schema';
import { getSecret, getAllParams } from 'lib/config';
import { dispatchWorker } from 'lib/github';

const ADMIN_ID = ${adminId};

export default async function (cq) {
  if (!cq || cq.from?.id !== ADMIN_ID) return;
  await api.answerCallbackQuery({ callback_query_id: cq.id });

  const [action, idStr] = (cq.data || '').split(':');
  const signalId = Number(idStr);
  const chatId = cq.message?.chat?.id;
  const messageId = cq.message?.message_id;
  if (!signalId || !chatId) return;

  const sig = await db.select().from(signals).where(eq(signals.id, signalId)).get();
  if (!sig) return;

  if (action === 'rej') {
    await db.update(signals).set({ status: 'rejected' }).where(eq(signals.id, signalId)).run();
    await api.editMessageText({ chat_id: chatId, message_id: messageId, text: \`Signal #\${signalId} rejected.\` });
    return;
  }

  if (action === 'exec') {
    if (sig.status !== 'pending') {
      await api.sendMessage({ chat_id: chatId, text: \`Signal #\${signalId} already \${sig.status}.\` });
      return;
    }
    await db.update(signals).set({ status: 'executing' }).where(eq(signals.id, signalId)).run();
    await api.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: \`ROUTING #\${signalId} (\${sig.symbol} \${sig.direction}) to \${sig.assetClass.toUpperCase()} accounts...\`,
    });

    try {
      const [ghPat, ghRepo, params, accts] = await Promise.all([
        getSecret('GH_PAT'),
        getSecret('GH_REPO'),
        getAllParams(),
        db.select().from(accounts).where(eq(accounts.active, 1)).all(),
      ]);
      await dispatchWorker({
        ghPat,
        ghRepo,
        mode: 'execute_multi',
        payload: { chatId, signal: sig, params, accounts: accts },
      });
    } catch (err) {
      await db.update(signals).set({ status: 'failed' }).where(eq(signals.id, signalId)).run();
      await api.sendMessage({ chat_id: chatId, text: \`Dispatch error: \${err.message}\` });
    }
  }
}
`,

    '.github/workflows/trade_runner.yml': `name: Binance Deriv PropFirm Cloud Engine

on:
  schedule:
    - cron: '0 * * * *'
    - cron: '55 23 * * *'
  workflow_dispatch:
    inputs:
      mode:
        required: true
        type: string
        default: 'scan_now'
      payload_json:
        required: false
        type: string
        default: '{}'

jobs:
  execute-desk:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: '3.11'
      - name: Install dependencies
        run: pip install -r requirements.txt
      - name: Run Multi-Broker Engine
        env:
          MODE: \${{ github.event.inputs.mode || (github.event.schedule == '55 23 * * *' && 'sweep_profits' || 'scan_now') }}
          PAYLOAD_JSON: \${{ github.event.inputs.payload_json || '{}' }}
          TG_BOT_TOKEN: \${{ secrets.TG_BOT_TOKEN }}
          DEFAULT_CHAT_ID: \${{ secrets.DEFAULT_CHAT_ID }}
          ACCOUNTS_CREDENTIALS_JSON: \${{ secrets.ACCOUNTS_CREDENTIALS_JSON }}
          IS_DEMO: 'true'
        run: python scripts/multi_broker_desk.py
`,

    'scripts/multi_broker_desk.py': `import json
import os
import traceback
import ccxt
import numpy as np
import pandas as pd
import requests
from websocket import create_connection

TG_BOT_TOKEN = os.environ["TG_BOT_TOKEN"]
DEFAULT_CHAT_ID = os.environ["DEFAULT_CHAT_ID"]
IS_DEMO = os.environ.get("IS_DEMO", "true").lower() == "true"
CREDS_MAP = json.loads(os.environ.get("ACCOUNTS_CREDENTIALS_JSON", "{}"))
DERIV_WS_URL = "wss://ws.derivws.com/websockets/v3?app_id=1089"


def send_tg(chat_id: str, text: str):
    requests.post(
        f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendMessage",
        json={"chat_id": chat_id, "text": text[:3950]},
        timeout=15,
    )


def compute_indicators(df: pd.DataFrame, params: dict) -> dict:
    close = df["close"].astype(float)
    high = df["high"].astype(float)
    low = df["low"].astype(float)

    ema_fast = close.ewm(span=int(params.get("ema_fast", 50)), adjust=False).mean().iloc[-1]
    ema_slow = close.ewm(span=int(params.get("ema_slow", 200)), adjust=False).mean().iloc[-1]

    delta = close.diff()
    gain = delta.clip(lower=0).rolling(14).mean()
    loss = (-delta.clip(upper=0)).rolling(14).mean()
    rsi = (100 - (100 / (1 + (gain / loss.replace(0, np.nan))))).iloc[-1]

    tr = pd.concat([high - low, (high - close.shift()).abs(), (low - close.shift()).abs()], axis=1).max(axis=1)
    atr = tr.rolling(14).mean().iloc[-1]

    return {
        "last_close": round(float(close.iloc[-1]), 5),
        "ema_fast": round(float(ema_fast), 5),
        "ema_slow": round(float(ema_slow), 5),
        "rsi14": round(float(rsi), 2),
        "atr14": round(float(atr), 5),
    }


def calc_size(equity: float, risk_pct: float, entry: float, stop_loss: float) -> float:
    stop_dist = abs(entry - stop_loss)
    if stop_dist <= 0:
        raise ValueError("Stop-loss distance must be > 0")
    return (equity * (risk_pct / 100.0)) / stop_dist


def get_binance_client(cfg: dict):
    ex = ccxt.binanceusdm({
        "apiKey": cfg["key"],
        "secret": cfg["secret"],
        "enableRateLimit": True,
    })
    if IS_DEMO:
        ex.enable_demo_trading(True)
    return ex


def deriv_rpc(token: str, payload: dict) -> dict:
    ws = create_connection(DERIV_WS_URL, timeout=15)
    try:
        ws.send(json.dumps({"authorize": token}))
        auth_res = json.loads(ws.recv())
        if "error" in auth_res:
            raise RuntimeError(f"Deriv Auth Error: {auth_res['error']['message']}")
        ws.send(json.dumps(payload))
        res = json.loads(ws.recv())
        if "error" in res:
            raise RuntimeError(f"Deriv API Error: {res['error']['message']}")
        return res
    finally:
        ws.close()


def scan_markets(chat_id: str, params: dict):
    rsi_long = float(params.get("rsi_long_max", 40))
    rsi_short = float(params.get("rsi_short_min", 60))
    candidates = []

    try:
        bn = ccxt.binanceusdm({"enableRateLimit": True})
        for sym in ["BTC/USDT", "ETH/USDT", "SOL/USDT"]:
            ohlcv = bn.fetch_ohlcv(sym, timeframe="1h", limit=220)
            df = pd.DataFrame(ohlcv, columns=["ts", "open", "high", "low", "close", "vol"])
            candidates.append(("binance", sym, compute_indicators(df, params)))
    except Exception as e:
        send_tg(chat_id, f"Binance scan warning: {e}")

    try:
        ws = create_connection(DERIV_WS_URL, timeout=15)
        for sym in ["frxXAUUSD", "R_75", "frxEURUSD"]:
            ws.send(json.dumps({
                "ticks_history": sym,
                "adjust_start_time": 1,
                "count": 220,
                "end": "latest",
                "granularity": 3600,
                "style": "candles",
            }))
            res = json.loads(ws.recv())
            candles = res.get("candles", [])
            if len(candles) >= 200:
                df = pd.DataFrame(candles)[["open", "high", "low", "close"]]
                candidates.append(("deriv", sym, compute_indicators(df, params)))
        ws.close()
    except Exception as e:
        send_tg(chat_id, f"Deriv scan warning: {e}")

    prop_cfg = next((c for c in CREDS_MAP.values() if c.get("type") == "propfirm"), None)
    if prop_cfg:
        try:
            headers = {"auth-token": prop_cfg["metaapi_token"]}
            acct_id = prop_cfg["metaapi_account_id"]
            for sym in ["XAUUSD", "EURUSD", "NAS100"]:
                r = requests.get(
                    f"https://mt-market-data-client-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/{acct_id}/historical-market-data/symbols/{sym}/timeframes/1h/candles",
                    headers=headers,
                    params={"limit": 220},
                    timeout=20,
                )
                if r.status_code == 200:
                    rows = r.json()
                    if len(rows) >= 200:
                        df = pd.DataFrame(rows)[["open", "high", "low", "close"]]
                        candidates.append(("propfirm", sym, compute_indicators(df, params)))
        except Exception as e:
            send_tg(chat_id, f"Prop Firm scan warning: {e}")

    triggered = 0
    for asset_class, symbol, ind in candidates:
        bullish = ind["last_close"] > ind["ema_slow"] and ind["rsi14"] <= rsi_long
        bearish = ind["last_close"] < ind["ema_slow"] and ind["rsi14"] >= rsi_short
        if bullish or bearish:
            triggered += 1
            snap = {"asset_class": asset_class, "symbol": symbol, "timeframe": "1H", **ind}
            send_tg(chat_id, f"SETUP DETECTED ({asset_class.upper()} - {symbol}):\\n/eval {json.dumps(snap)}")

    if triggered == 0:
        send_tg(chat_id, f"1H Scan Complete ({len(candidates)} markets checked): No EMA/RSI setups triggered.")


def execute_across_accounts(sig: dict, registered_accounts: list, params: dict) -> list[str]:
    logs = []
    target_class = sig["assetClass"]

    for acct_key, cfg in CREDS_MAP.items():
        if cfg.get("type") != target_class:
            continue

        reg = next((a for a in registered_accounts if a["accountKey"] == acct_key), None)
        if reg and reg.get("active") == 0:
            continue

        try:
            if target_class == "binance":
                ex = get_binance_client(cfg)
                bal = ex.fetch_balance()
                equity = float(bal["total"].get("USDT", 0.0))
                qty = round(calc_size(equity, sig["riskPct"], sig["entryPrice"], sig["stopLoss"]), 3)
                side = "buy" if sig["direction"] == "LONG" else "sell"
                exit_side = "sell" if sig["direction"] == "LONG" else "buy"

                order = ex.create_order(sig["symbol"], "market", side, qty)
                ex.create_order(
                    sig["symbol"], "STOP_MARKET", exit_side, qty,
                    params={"stopPrice": sig["stopLoss"], "closePosition": True},
                )
                ex.create_order(
                    sig["symbol"], "TAKE_PROFIT_MARKET", exit_side, qty,
                    params={"stopPrice": sig["takeProfit"], "closePosition": True},
                )
                logs.append(f"[{acct_key}] Filled {side.upper()} {qty} {sig['symbol']} (Eq: \${equity:.2f}) | ID: {order['id']}")

            elif target_class == "deriv":
                bal_res = deriv_rpc(cfg["token"], {"balance": 1})
                equity = float(bal_res["balance"]["balance"])
                stake = round(max(1.0, equity * (sig["riskPct"] / 100.0)), 2)
                mult = int(params.get("deriv_multiplier", 50))
                contract_type = "MULTUP" if sig["direction"] == "LONG" else "MULTDOWN"
                tp_dollars = round(stake * float(params.get("min_rr", 2.4)), 2)

                buy_res = deriv_rpc(cfg["token"], {
                    "buy": 1,
                    "price": stake,
                    "parameters": {
                        "amount": stake,
                        "basis": "stake",
                        "contract_type": contract_type,
                        "currency": "USD",
                        "symbol": sig["symbol"],
                        "multiplier": mult,
                        "limit_order": {
                            "stop_loss": stake,
                            "take_profit": tp_dollars,
                        },
                    },
                })
                cid = buy_res["buy"]["contract_id"]
                logs.append(f"[{acct_key}] Opened {contract_type} {sig['symbol']} Stake \${stake} (x{mult}) | Contract #{cid}")

            elif target_class == "propfirm":
                headers = {"auth-token": cfg["metaapi_token"], "Content-Type": "application/json"}
                acct_id = cfg["metaapi_account_id"]
                base_client = f"https://mt-client-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/{acct_id}"

                acct_info = requests.get(f"{base_client}/account-information", headers=headers, timeout=15).json()
                equity = float(acct_info.get("equity", 0))
                balance = float(acct_info.get("balance", equity))

                max_dd_pct = float(params.get("prop_max_daily_dd_pct", 3.0))
                if balance > 0 and ((balance - equity) / balance) * 100.0 >= max_dd_pct:
                    logs.append(f"[{acct_key}] BLOCKED: Daily drawdown guard ({max_dd_pct}%) active.")
                    continue

                contract_size = 100.0 if "XAU" in sig["symbol"] else (1.0 if "NAS" in sig["symbol"] else 100000.0)
                raw_lots = calc_size(equity, sig["riskPct"], sig["entryPrice"], sig["stopLoss"]) / contract_size
                lots = round(max(0.01, raw_lots), 2)

                trade_payload = {
                    "actionType": "ORDER_TYPE_BUY" if sig["direction"] == "LONG" else "ORDER_TYPE_SELL",
                    "symbol": sig["symbol"],
                    "volume": lots,
                    "stopLoss": sig["stopLoss"],
                    "takeProfit": sig["takeProfit"],
                    "comment": f"AIDesk#{sig['id']}",
                }
                r = requests.post(f"{base_client}/trade", headers=headers, json=trade_payload, timeout=20)
                r.raise_for_status()
                logs.append(f"[{acct_key}] MT5 Filled {lots} lots {sig['symbol']} (Eq: \${equity:.2f})")
        except Exception as exc:
            logs.append(f"[{acct_key}] EXECUTION ERROR: {exc}")

    return logs


def run_profit_sweep(registered_accounts: list, params: dict) -> list[str]:
    sweep_ratio = float(params.get("sweep_ratio", 0.50))
    reports = []

    for acct in registered_accounts:
        acct_key = acct["accountKey"]
        hwm = float(acct["highWaterMark"])
        cfg = CREDS_MAP.get(acct_key)
        if not cfg:
            continue

        try:
            if cfg["type"] == "binance":
                ex = get_binance_client(cfg)
                bal = ex.fetch_balance()
                eq = float(bal["total"].get("USDT", 0.0))
                if eq > hwm:
                    gain = eq - hwm
                    sweep_amt = round(gain * sweep_ratio, 2)
                    new_hwm = round(hwm + (gain - sweep_amt), 2)
                    if sweep_amt >= 1.0 and not IS_DEMO:
                        ex.transfer("USDT", sweep_amt, "future", "spot")
                    reports.append(
                        f"[{acct_key}] NEW HWM! Gain +\${gain:.2f} | 50% Reserve: \${sweep_amt:.2f} | Compounding Base: \${new_hwm:.2f}\\n"
                        f"Lock ledger: /updatehwm {acct_key} {new_hwm} {sweep_amt}"
                    )
                else:
                    reports.append(f"[{acct_key}] Eq \${eq:.2f} <= HWM \${hwm:.2f} (No sweep)")

            elif cfg["type"] == "deriv":
                eq = float(deriv_rpc(cfg["token"], {"balance": 1})["balance"]["balance"])
                if eq > hwm:
                    gain = eq - hwm
                    sweep_amt = round(gain * sweep_ratio, 2)
                    new_hwm = round(hwm + (gain - sweep_amt), 2)
                    reports.append(
                        f"[{acct_key}] Deriv Gain +\${gain:.2f} | 50% Reserve: \${sweep_amt:.2f}\\n"
                        f"Lock ledger: /updatehwm {acct_key} {new_hwm} {sweep_amt}"
                    )
                else:
                    reports.append(f"[{acct_key}] Eq \${eq:.2f} <= HWM \${hwm:.2f} (No sweep)")

            elif cfg["type"] == "propfirm":
                headers = {"auth-token": cfg["metaapi_token"]}
                acct_id = cfg["metaapi_account_id"]
                info = requests.get(
                    f"https://mt-client-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/{acct_id}/account-information",
                    headers=headers,
                    timeout=15,
                ).json()
                eq = float(info.get("equity", 0))
                reports.append(f"[{acct_key}] Prop Firm Equity: \${eq:.2f} (Keep profits in account until payout day)")
        except Exception as exc:
            reports.append(f"[{acct_key}] Sweep check error: {exc}")

    return reports


def flatten_all_positions() -> list[str]:
    results = []
    for acct_key, cfg in CREDS_MAP.items():
        atype = cfg.get("type")
        try:
            if atype == "binance":
                ex = get_binance_client(cfg)
                for pos in ex.fetch_positions():
                    amt = abs(float(pos.get("contracts") or 0))
                    if amt > 0:
                        close_side = "sell" if pos["side"] == "long" else "buy"
                        ex.create_order(pos["symbol"], "market", close_side, amt, params={"reduceOnly": True})
                        results.append(f"[{acct_key}] Closed {pos['symbol']} ({amt})")

            elif atype == "deriv":
                deriv_rpc(cfg["token"], {"sell_expired": 1})
                portfolio = deriv_rpc(cfg["token"], {"portfolio": 1}).get("portfolio", {}).get("contracts", [])
                for c in portfolio:
                    deriv_rpc(cfg["token"], {"sell": int(c["contract_id"]), "price": 0})
                    results.append(f"[{acct_key}] Sold Deriv contract #{c['contract_id']}")

            elif atype == "propfirm":
                headers = {"auth-token": cfg["metaapi_token"], "Content-Type": "application/json"}
                acct_id = cfg["metaapi_account_id"]
                base_client = f"https://mt-client-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/{acct_id}"
                positions = requests.get(f"{base_client}/positions", headers=headers, timeout=15).json()
                for p in positions:
                    requests.post(
                        f"{base_client}/trade",
                        headers=headers,
                        json={"actionType": "POSITION_CLOSE_ID", "positionId": p["id"]},
                        timeout=15,
                    )
                    results.append(f"[{acct_key}] Closed MT5 position #{p['id']}")
        except Exception as exc:
            results.append(f"[{acct_key}] Flatten error: {exc}")

    return results


def main():
    mode = os.environ.get("MODE", "scan_now")
    payload = json.loads(os.environ.get("PAYLOAD_JSON", "{}"))
    chat_id = str(payload.get("chatId") or DEFAULT_CHAT_ID)
    params = payload.get("params", {})
    registered_accounts = payload.get("accounts", [])

    try:
        if mode == "execute_multi":
            logs = execute_across_accounts(payload["signal"], registered_accounts, params)
            send_tg(chat_id, "EXECUTION REPORT:\\n" + ("\\n".join(logs) if logs else "No active matching accounts."))
        elif mode == "sweep_profits":
            reports = run_profit_sweep(registered_accounts, params)
            send_tg(chat_id, "50/50 PROFIT SWEEP REPORT:\\n" + ("\\n".join(reports) if reports else "No accounts configured."))
        elif mode == "kill_all":
            kill_logs = flatten_all_positions()
            send_tg(chat_id, "KILL-SWITCH REPORT:\\n" + ("\\n".join(kill_logs) if kill_logs else "All accounts flat."))
        else:
            scan_markets(chat_id, params)
    except Exception as exc:
        send_tg(chat_id, f"WORKER ERROR:\\n{exc}\\n\\n{traceback.format_exc()[-500:]}")
        raise


if __name__ == "__main__":
    main()
`,
  };

  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(process.cwd(), relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
    console.log('Created:', relPath);
  }

  console.log('\nALL FILES CREATED SUCCESSFULLY with ADMIN_ID =', adminId);
  rl.close();
});