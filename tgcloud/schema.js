import { table, integer, text, real } from 'sdk/db';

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
