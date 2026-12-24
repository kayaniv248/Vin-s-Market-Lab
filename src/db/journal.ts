import { desc, eq, inArray } from 'drizzle-orm';
import type { CustomAlertRule, PersistedAlertOutcome, TriggeredAlert } from '../types/market.ts';
import { db, isSqlConfigured } from './index.ts';
import { alertJournal, appState, customAlertRules } from './schema.ts';

export async function dbLoadAlerts(limit = 1000): Promise<TriggeredAlert[]> {
  if (!isSqlConfigured()) return [];
  try {
    const rows = await db
      .select({ alertJson: alertJournal.alertJson })
      .from(alertJournal)
      .orderBy(desc(alertJournal.timeIso))
      .limit(limit);
    return rows.map((r) => r.alertJson);
  } catch (error) {
    console.error('Database load alerts failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbUpsertAlert(alert: TriggeredAlert): Promise<void> {
  if (!isSqlConfigured()) return;
  const sessionDate = alert.sessionDate || new Date(Date.parse(alert.time) + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  const normalized: TriggeredAlert = { ...alert, sessionDate };
  try {
    await db
      .insert(alertJournal)
      .values({
        id: normalized.id,
        sessionDate,
        timeIso: normalized.time,
        sym: normalized.sym,
        side: normalized.side,
        category: normalized.category,
        contractLabel: normalized.contractLabel || normalized.sym,
        telegramSent: Boolean(normalized.telegramSent),
        isExitAlert: Boolean(normalized.isExitAlert),
        finalized: Boolean(normalized.savedOutcome?.finalized),
        alertJson: normalized,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: alertJournal.id,
        set: {
          sessionDate,
          telegramSent: Boolean(normalized.telegramSent),
          finalized: Boolean(normalized.savedOutcome?.finalized),
          alertJson: normalized,
          updatedAt: new Date(),
        },
      });
  } catch (error) {
    console.error('Database upsert alert failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbMarkAlertsTelegramSent(ids: string[], alertsById: Map<string, TriggeredAlert>): Promise<void> {
  if (!isSqlConfigured() || ids.length === 0) return;
  try {
    const validIds = ids.filter((id) => alertsById.has(id));
    if (validIds.length === 0) return;
    await Promise.all(
      validIds.map((id) => {
        const a = alertsById.get(id)!;
        return db
          .update(alertJournal)
          .set({
            telegramSent: Boolean(a.telegramSent),
            alertJson: a,
            updatedAt: new Date(),
          })
          .where(eq(alertJournal.id, id));
      })
    );
  } catch (error) {
    console.error('Database update telegramSent failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbSaveAlertOutcome(
  alertId: string,
  fullAlert: TriggeredAlert,
  outcome: PersistedAlertOutcome
): Promise<void> {
  if (!isSqlConfigured()) return;
  try {
    const updatedAlert: TriggeredAlert = { ...fullAlert, savedOutcome: outcome };
    await db
      .update(alertJournal)
      .set({
        telegramSent: Boolean(updatedAlert.telegramSent),
        finalized: Boolean(outcome.finalized),
        alertJson: updatedAlert,
        updatedAt: new Date(),
      })
      .where(eq(alertJournal.id, alertId));
  } catch (error) {
    console.error('Database update alert outcome failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbClearAlerts(): Promise<void> {
  if (!isSqlConfigured()) return;
  try {
    await db.delete(alertJournal);
  } catch (error) {
    console.error('Database clear alerts failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbDeleteAlertsByIds(ids: string[]): Promise<void> {
  if (!isSqlConfigured() || ids.length === 0) return;
  try {
    await db.delete(alertJournal).where(inArray(alertJournal.id, ids));
  } catch (error) {
    console.error('Database delete alerts failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbLoadCustomRules(): Promise<CustomAlertRule[]> {
  if (!isSqlConfigured()) return [];
  try {
    const rows = await db
      .select()
      .from(customAlertRules)
      .orderBy(desc(customAlertRules.createdAt))
      .limit(100);
    return rows.map((r) => ({
      id: r.id,
      sym: r.sym,
      side: r.side === 'SELL' ? 'SELL' : 'BUY',
      condition: r.condition === 'BELOW' ? 'BELOW' : 'ABOVE',
      targetPrice: Number(r.targetPrice),
      note: r.note || '',
      active: Boolean(r.active),
      triggeredAt: r.triggeredAt ?? null,
      createdAt: r.createdAt,
    }));
  } catch (error) {
    console.error('Database load custom rules failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbUpsertCustomRule(rule: CustomAlertRule): Promise<void> {
  if (!isSqlConfigured()) return;
  try {
    await db
      .insert(customAlertRules)
      .values({
        id: rule.id,
        sym: rule.sym,
        side: rule.side,
        condition: rule.condition,
        targetPrice: rule.targetPrice,
        note: rule.note || '',
        active: Boolean(rule.active),
        triggeredAt: rule.triggeredAt ?? null,
        createdAt: rule.createdAt,
      })
      .onConflictDoUpdate({
        target: customAlertRules.id,
        set: {
          active: Boolean(rule.active),
          triggeredAt: rule.triggeredAt ?? null,
        },
      });
  } catch (error) {
    console.error('Database upsert custom rule failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbDeleteCustomRule(id: string): Promise<void> {
  if (!isSqlConfigured()) return;
  try {
    await db.delete(customAlertRules).where(eq(customAlertRules.id, id));
  } catch (error) {
    console.error('Database delete custom rule failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbGetAppState<T extends Record<string, unknown>>(key: string): Promise<T | null> {
  if (!isSqlConfigured()) return null;
  try {
    const rows = await db
      .select({ value: appState.value })
      .from(appState)
      .where(eq(appState.key, key))
      .limit(1);
    return rows.length > 0 ? (rows[0].value as T) : null;
  } catch (error) {
    console.error('Database get app_state failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function dbSetAppState(key: string, value: Record<string, unknown>): Promise<void> {
  if (!isSqlConfigured()) return;
  try {
    await db
      .insert(appState)
      .values({ key, value, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: appState.key,
        set: { value, updatedAt: new Date() },
      });
  } catch (error) {
    console.error('Database set app_state failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}
