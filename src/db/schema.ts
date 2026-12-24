import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import type { TriggeredAlert } from '../types/market.ts';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const alertJournal = pgTable(
  'alert_journal',
  {
    id: text('id').primaryKey(),
    sessionDate: text('session_date').notNull(), // YYYY-MM-DD (IST)
    timeIso: text('time_iso').notNull(),
    sym: text('sym').notNull(),
    side: text('side').notNull(),
    category: text('category').notNull(),
    contractLabel: text('contract_label').notNull(),
    telegramSent: boolean('telegram_sent').notNull().default(false),
    isExitAlert: boolean('is_exit_alert').notNull().default(false),
    finalized: boolean('finalized').notNull().default(false),
    alertJson: jsonb('alert_json').$type<TriggeredAlert>().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_alert_journal_session_date').on(table.sessionDate),
    index('idx_alert_journal_time_iso').on(table.timeIso),
  ]
);

export const customAlertRules = pgTable('custom_alert_rules', {
  id: text('id').primaryKey(),
  sym: text('sym').notNull(),
  side: text('side').notNull(),
  condition: text('condition').notNull(),
  targetPrice: doublePrecision('target_price').notNull(),
  note: text('note').notNull().default(''),
  active: boolean('active').notNull().default(true),
  triggeredAt: text('triggered_at'),
  createdAt: text('created_at').notNull(),
});

export const appState = pgTable('app_state', {
  key: text('key').primaryKey(),
  value: jsonb('value').$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const telegramLogs = pgTable(
  'telegram_logs',
  {
    id: text('id').primaryKey(),
    sentAt: text('sent_at').notNull(), // ISO timestamp
    sessionDate: text('session_date').notNull(), // YYYY-MM-DD (IST)
    monthKey: text('month_key').notNull(), // YYYY-MM (IST)
    yearKey: text('year_key').notNull(), // YYYY (IST)
    category: text('category').notNull(),
    deliveryType: text('delivery_type').notNull(), // text | photo | document
    symbol: text('symbol'),
    contractLabel: text('contract_label'),
    title: text('title').notNull(),
    messagePreview: text('message_preview').notNull(),
    recipientMask: text('recipient_mask').notNull(),
    ok: boolean('ok').notNull().default(false),
    deliveredCount: integer('delivered_count').notNull().default(0),
    totalTargets: integer('total_targets').notNull().default(0),
    errorMessage: text('error_message'),
    relatedAlertId: text('related_alert_id'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_telegram_logs_session_date').on(table.sessionDate),
    index('idx_telegram_logs_month_key').on(table.monthKey),
    index('idx_telegram_logs_year_key').on(table.yearKey),
    index('idx_telegram_logs_sent_at').on(table.sentAt),
    index('idx_telegram_logs_category').on(table.category),
    index('idx_telegram_logs_ok').on(table.ok),
  ]
);
