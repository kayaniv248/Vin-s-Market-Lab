import { and, asc, desc, eq, gte, like, lte, sql, type SQL } from 'drizzle-orm';
import type {
  TelegramDeliveryType,
  TelegramLogCategory,
  TelegramLogEntry,
  TriggeredAlert,
} from '../types/market.ts';
import { db, isSqlConfigured } from './index.ts';
import { alertJournal, telegramLogs } from './schema.ts';

export async function dbInsertTelegramLog(entry: TelegramLogEntry): Promise<void> {
  if (!isSqlConfigured()) return;
  try {
    await db
      .insert(telegramLogs)
      .values({
        id: entry.id,
        sentAt: entry.sentAt,
        sessionDate: entry.sessionDate,
        monthKey: entry.monthKey,
        yearKey: entry.yearKey,
        category: entry.category,
        deliveryType: entry.deliveryType,
        symbol: entry.symbol ?? null,
        contractLabel: entry.contractLabel ?? null,
        title: entry.title,
        messagePreview: entry.messagePreview,
        recipientMask: entry.recipientMask,
        ok: Boolean(entry.ok),
        deliveredCount: entry.deliveredCount,
        totalTargets: entry.totalTargets,
        errorMessage: entry.errorMessage ?? null,
        relatedAlertId: entry.relatedAlertId ?? null,
      })
      .onConflictDoNothing({ target: telegramLogs.id });
  } catch (error) {
    console.error('Database insert telegram log failed:', error);
  }
}

export async function dbQueryAlertsByPeriod(params: {
  mode: 'daily' | 'monthly' | 'yearly';
  periodKey: string;
  delivery: 'sent' | 'all';
}): Promise<TriggeredAlert[]> {
  if (!isSqlConfigured()) return [];
  try {
    const conditions: SQL[] = [eq(alertJournal.isExitAlert, false)];
    if (params.mode === 'daily') {
      conditions.push(eq(alertJournal.sessionDate, params.periodKey));
    } else if (params.mode === 'monthly') {
      conditions.push(like(alertJournal.sessionDate, `${params.periodKey}-%`));
    } else {
      conditions.push(like(alertJournal.sessionDate, `${params.periodKey}-%`));
    }
    if (params.delivery === 'sent') {
      conditions.push(eq(alertJournal.telegramSent, true));
    }
    const rows = await db
      .select({ alertJson: alertJournal.alertJson })
      .from(alertJournal)
      .where(and(...conditions))
      .orderBy(asc(alertJournal.timeIso));
    return rows.map((r) => r.alertJson);
  } catch (error) {
    console.error('Database query alerts by period failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbGetAvailableAlertDates(): Promise<string[]> {
  if (!isSqlConfigured()) return [];
  try {
    const rows = await db
      .selectDistinct({ sessionDate: alertJournal.sessionDate })
      .from(alertJournal)
      .where(eq(alertJournal.isExitAlert, false))
      .orderBy(desc(alertJournal.sessionDate));
    return rows.map((r) => r.sessionDate).filter(Boolean);
  } catch (error) {
    console.error('Database available alert dates failed:', error);
    return [];
  }
}

export interface TelegramLogQueryFilters {
  fromDate?: string;
  toDate?: string;
  sessionDate?: string;
  monthKey?: string;
  yearKey?: string;
  category?: TelegramLogCategory | 'ALL';
  status?: 'ALL' | 'SENT' | 'FAILED';
  search?: string;
  limit?: number;
  offset?: number;
}

function buildTelegramLogWhere(filters: TelegramLogQueryFilters): SQL | undefined {
  const conds: SQL[] = [];
  if (filters.sessionDate) {
    conds.push(eq(telegramLogs.sessionDate, filters.sessionDate));
  }
  if (filters.monthKey) {
    conds.push(eq(telegramLogs.monthKey, filters.monthKey));
  }
  if (filters.yearKey) {
    conds.push(eq(telegramLogs.yearKey, filters.yearKey));
  }
  if (filters.fromDate) {
    conds.push(gte(telegramLogs.sessionDate, filters.fromDate));
  }
  if (filters.toDate) {
    conds.push(lte(telegramLogs.sessionDate, filters.toDate));
  }
  if (filters.category && filters.category !== 'ALL') {
    conds.push(eq(telegramLogs.category, filters.category));
  }
  if (filters.status === 'SENT') {
    conds.push(eq(telegramLogs.ok, true));
  } else if (filters.status === 'FAILED') {
    conds.push(eq(telegramLogs.ok, false));
  }
  return conds.length > 0 ? and(...conds) : undefined;
}

export async function dbQueryTelegramLogs(filters: TelegramLogQueryFilters): Promise<{
  total: number;
  succeeded: number;
  failed: number;
  logs: TelegramLogEntry[];
}> {
  if (!isSqlConfigured()) {
    return { total: 0, succeeded: 0, failed: 0, logs: [] };
  }
  try {
    const whereClause = buildTelegramLogWhere(filters);
    const searchQ = (filters.search || '').trim().toLowerCase();
    const limit = Math.min(500, Math.max(1, filters.limit || 200));
    const offset = Math.max(0, filters.offset || 0);

    const rows = await db
      .select()
      .from(telegramLogs)
      .where(whereClause)
      .orderBy(desc(telegramLogs.sentAt))
      .limit(searchQ ? 2000 : limit)
      .offset(searchQ ? 0 : offset);

    const mapped: TelegramLogEntry[] = rows.map((r) => ({
      id: r.id,
      sentAt: r.sentAt,
      sessionDate: r.sessionDate,
      monthKey: r.monthKey,
      yearKey: r.yearKey,
      category: r.category as TelegramLogCategory,
      deliveryType: (r.deliveryType === 'photo' || r.deliveryType === 'document'
        ? r.deliveryType
        : 'text') as TelegramDeliveryType,
      symbol: r.symbol ?? null,
      contractLabel: r.contractLabel ?? null,
      title: r.title,
      messagePreview: r.messagePreview,
      recipientMask: r.recipientMask,
      ok: Boolean(r.ok),
      deliveredCount: Number(r.deliveredCount || 0),
      totalTargets: Number(r.totalTargets || 0),
      errorMessage: r.errorMessage ?? null,
      relatedAlertId: r.relatedAlertId ?? null,
    }));

    if (searchQ) {
      const filtered = mapped.filter(
        (l) =>
          (l.symbol && l.symbol.toLowerCase().includes(searchQ)) ||
          (l.contractLabel && l.contractLabel.toLowerCase().includes(searchQ)) ||
          l.title.toLowerCase().includes(searchQ) ||
          l.messagePreview.toLowerCase().includes(searchQ) ||
          l.category.toLowerCase().includes(searchQ) ||
          (l.errorMessage && l.errorMessage.toLowerCase().includes(searchQ))
      );
      const succeeded = filtered.filter((l) => l.ok).length;
      const failed = filtered.length - succeeded;
      return {
        total: filtered.length,
        succeeded,
        failed,
        logs: filtered.slice(offset, offset + limit),
      };
    }

    const [agg] = await db
      .select({
        total: sql<number>`count(*)::int`,
        succeeded: sql<number>`count(*) filter (where ${telegramLogs.ok} = true)::int`,
        failed: sql<number>`count(*) filter (where ${telegramLogs.ok} = false)::int`,
      })
      .from(telegramLogs)
      .where(whereClause);

    return {
      total: Number(agg?.total || 0),
      succeeded: Number(agg?.succeeded || 0),
      failed: Number(agg?.failed || 0),
      logs: mapped,
    };
  } catch (error) {
    console.error('Database query telegram logs failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbGetTelegramStatsForPeriod(params: {
  mode: 'daily' | 'monthly' | 'yearly';
  periodKey: string;
}): Promise<{ total: number; ok: number; failed: number }> {
  if (!isSqlConfigured()) return { total: 0, ok: 0, failed: 0 };
  try {
    const cond =
      params.mode === 'daily'
        ? eq(telegramLogs.sessionDate, params.periodKey)
        : params.mode === 'monthly'
          ? eq(telegramLogs.monthKey, params.periodKey)
          : eq(telegramLogs.yearKey, params.periodKey);
    const [row] = await db
      .select({
        total: sql<number>`count(*)::int`,
        ok: sql<number>`count(*) filter (where ${telegramLogs.ok} = true)::int`,
        failed: sql<number>`count(*) filter (where ${telegramLogs.ok} = false)::int`,
      })
      .from(telegramLogs)
      .where(cond);
    return {
      total: Number(row?.total || 0),
      ok: Number(row?.ok || 0),
      failed: Number(row?.failed || 0),
    };
  } catch (error) {
    console.error('Database telegram stats failed:', error);
    return { total: 0, ok: 0, failed: 0 };
  }
}
