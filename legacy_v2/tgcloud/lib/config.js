import { db } from 'sdk';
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
  if (!row) throw new Error(`Missing secret: ${key}. Set with /setkey ${key} <value>`);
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
