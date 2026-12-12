import { db } from 'sdk';
import { eq } from 'sdk/db';
import { secrets } from 'schema';
import { fetchJsonWithRetry } from 'lib/http';

const ANALYST_SYSTEM = 'You are an institutional quantitative market-structure analyst for Binance Crypto Futures, Deriv Synthetic/Forex Multipliers, and Prop Firm MT5 markets. Analyze ONLY the verified indicator telemetry provided. NEVER invent prices. Default to NO_TRADE if RSI is neutral (41-59) or price is chopping across ema_slow. LONG: entry near last_close, stop_loss = 1.3x to 2.1x atr14 below entry, take_profit >= 2.4x stop distance above entry. SHORT: entry near last_close, stop_loss = 1.3x to 2.1x atr14 above entry, take_profit >= 2.4x stop distance below entry. Return ONLY raw JSON.';

const RISK_OFFICER_SYSTEM = 'You are an adversarial Risk Officer protecting both personal compounding accounts and strict Prop Firm drawdown rules. VETO any proposal if: (1) Reward-to-Risk ratio < min_rr; (2) Stop distance is < 1.0x atr14 or > 2.4x atr14; (3) Direction opposes ema_slow trend (LONG requires last_close > ema_slow; SHORT requires last_close < ema_slow); (4) Chasing exhaustion (LONG with rsi14 > 68 or SHORT with rsi14 < 32). Output ONLY raw JSON.';

function extractJson(text) {
  const clean = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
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
    `Snapshot: ${JSON.stringify(snapshot)}\nReturn ONLY JSON: {"bias":"LONG"|"SHORT"|"NO_TRADE","entry":number,"stop_loss":number,"take_profit":number,"confidence":number,"thesis":"2 concise sentences"}`
  );

  if (proposal.bias === 'NO_TRADE' || Number(proposal.confidence) < minConf) {
    return { approved: false, reason: `Analyst filtered (${proposal.confidence}%): ${proposal.thesis}` };
  }

  const claudeKey = await getOptionalSecret('CLAUDE_KEY');
  const auditPrompt = `Min R:R: ${minRr}\nSnapshot: ${JSON.stringify(snapshot)}\nProposal: ${JSON.stringify(proposal)}\nReturn ONLY JSON: {"veto":boolean,"rr_ratio":number,"stop_atr_mult":number,"verdict":"1-2 sentences"}`;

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
