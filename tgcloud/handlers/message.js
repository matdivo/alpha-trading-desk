import { api, db } from 'sdk';
import { eq, desc } from 'sdk/db';
import { accounts, signals } from 'schema';
import { setSecret, getSecret, setParam, getAllParams } from 'lib/config';
import { evaluateSetup } from 'lib/consensus';
import { dispatchWorker } from 'lib/github';

const ADMIN_ID = 1002310373102;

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
      ].join('\n'),
    });
    return;
  }

  if (text.startsWith('/setkey ')) {
    const [, k, ...v] = text.split(/\s+/);
    if (!k || !v.length) return;
    await setSecret(k.toUpperCase(), v.join(' '));
    await api.sendMessage({ chat_id: chatId, text: `Saved ${k.toUpperCase()}.` });
    return;
  }

  if (text.startsWith('/setparam ')) {
    const [, p, val] = text.split(/\s+/);
    if (!p || val === undefined) return;
    await setParam(p.toLowerCase(), val);
    await api.sendMessage({ chat_id: chatId, text: `Updated ${p.toLowerCase()} = ${val}` });
    return;
  }

  if (text === '/params') {
    const params = await getAllParams();
    await api.sendMessage({
      chat_id: chatId,
      text: 'LIVE PARAMETERS:\n' + Object.entries(params).map(([k, v]) => `${k}: ${v}`).join('\n'),
    });
    return;
  }

  if (text.startsWith('/addaccount ')) {
    const [, acctKey, assetClass, hwmStr] = text.split(/\s+/);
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
    await api.sendMessage({ chat_id: chatId, text: `Registered ${acctKey.toUpperCase()} (${assetClass}) | HWM: $${hwm.toFixed(2)}` });
    return;
  }

  if (text.startsWith('/toggleaccount ')) {
    const [, acctKey, flagStr] = text.split(/\s+/);
    if (!acctKey) return;
    const flag = Number(flagStr) === 1 ? 1 : 0;
    await db
      .update(accounts)
      .set({ active: flag })
      .where(eq(accounts.accountKey, acctKey.toUpperCase()))
      .run();
    await api.sendMessage({
      chat_id: chatId,
      text: `Account ${acctKey.toUpperCase()} set to ${flag === 1 ? 'ACTIVE' : 'PAUSED'}.`,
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
      .map((a) => `${a.active ? '[ON]' : '[OFF]'} ${a.accountKey} [${a.assetClass}] | HWM: $${a.highWaterMark.toFixed(2)} | Swept: $${a.totalSwept.toFixed(2)}`)
      .join('\n');
    await api.sendMessage({ chat_id: chatId, text: list });
    return;
  }

  if (text.startsWith('/updatehwm ')) {
    const [, acctKey, newHwm, sweptAdd] = text.split(/\s+/);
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
    await api.sendMessage({ chat_id: chatId, text: `Locked ${acctKey.toUpperCase()} HWM -> $${Number(newHwm).toFixed(2)}` });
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
      text: rows.map((r) => `#${r.id} [${r.status.toUpperCase()}] ${r.symbol} ${r.direction} @ ${r.entryPrice}`).join('\n'),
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
    await api.sendMessage({ chat_id: chatId, text: `Dispatched [${modeMap[text]}] to GitHub Actions cloud worker.` });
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
          text: `FILTERED:\n${decision.reason}`,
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
          text: `AUTO-EXECUTING #${saved.id}: ${saved.symbol} ${saved.direction}\n${saved.reasoning}`,
        });
        return;
      }

      await api.editMessageText({
        chat_id: chatId,
        message_id: statusMsg.message_id,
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
      await api.editMessageText({
        chat_id: chatId,
        message_id: statusMsg.message_id,
        text: `Eval error: ${err.message}`,
      });
    }
  }
}
