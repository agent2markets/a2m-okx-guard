import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export interface ReservationResult {
  ok: boolean;
  reservationId?: string;
  usedDailyNotionalUsd: number;
  recentOrdersLastMinute: number;
  reason?: string;
  code?: 'A2M_BUDGET' | 'A2M_RATE_LIMIT';
}

export class SqliteBudgetLedger {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reservations (
        reservation_id TEXT PRIMARY KEY,
        mandate_id TEXT NOT NULL,
        day_utc TEXT NOT NULL,
        instrument TEXT NOT NULL,
        notional_usd REAL NOT NULL,
        status TEXT NOT NULL, -- RESERVED | COMMITTED | ROLLED_BACK
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_res_mandate_day ON reservations(mandate_id, day_utc, status);
      CREATE INDEX IF NOT EXISTS idx_res_created ON reservations(mandate_id, created_at_ms);
    `);
  }

  private utcDay(nowMs: number): string {
    return new Date(nowMs).toISOString().slice(0, 10);
  }

  /**
   * Atomically checks daily notional cap and per-minute order rate limit inside a single
   * IMMEDIATE SQLite transaction, preventing concurrent multi-agent or split-order races.
   */
  reserve(params: {
    mandateId: string;
    instrument: string;
    notionalUsd: number;
    maxDailyNotionalUsd: number;
    maxOrdersPerMinute: number;
    nowMs?: number;
  }): ReservationResult {
    const nowMs = params.nowMs ?? Date.now();
    const day = this.utcDay(nowMs);
    const windowStartMs = nowMs - 60_000;

    const txn = this.db.transaction((): ReservationResult => {
      const rateRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM reservations
           WHERE mandate_id = ? AND status IN ('RESERVED', 'COMMITTED') AND created_at_ms >= ?`
        )
        .get(params.mandateId, windowStartMs) as { cnt: number };

      const dailyRow = this.db
        .prepare(
          `SELECT COALESCE(SUM(notional_usd), 0) AS total FROM reservations
           WHERE mandate_id = ? AND day_utc = ? AND status IN ('RESERVED', 'COMMITTED')`
        )
        .get(params.mandateId, day) as { total: number };

      const usedDaily = Number(dailyRow?.total ?? 0);
      const recentCount = Number(rateRow?.cnt ?? 0);

      if (recentCount >= params.maxOrdersPerMinute) {
        return {
          ok: false,
          usedDailyNotionalUsd: usedDaily,
          recentOrdersLastMinute: recentCount,
          code: 'A2M_RATE_LIMIT',
          reason: `Rate limit exceeded: ${recentCount}/${params.maxOrdersPerMinute} orders in last 60s`,
        };
      }

      if (usedDaily + params.notionalUsd > params.maxDailyNotionalUsd + 1e-9) {
        return {
          ok: false,
          usedDailyNotionalUsd: usedDaily,
          recentOrdersLastMinute: recentCount,
          code: 'A2M_BUDGET',
          reason: `Daily notional limit exceeded: used $${usedDaily.toFixed(2)} + requested $${params.notionalUsd.toFixed(2)} > max $${params.maxDailyNotionalUsd.toFixed(2)}`,
        };
      }

      const reservationId = `res_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      this.db
        .prepare(
          `INSERT INTO reservations (reservation_id, mandate_id, day_utc, instrument, notional_usd, status, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, 'RESERVED', ?, ?)`
        )
        .run(reservationId, params.mandateId, day, params.instrument, params.notionalUsd, nowMs, nowMs);

      return {
        ok: true,
        reservationId,
        usedDailyNotionalUsd: usedDaily + params.notionalUsd,
        recentOrdersLastMinute: recentCount + 1,
      };
    });

    return txn.immediate();
  }

  commit(reservationId: string, actualNotionalUsd?: number): void {
    const nowMs = Date.now();
    if (actualNotionalUsd !== undefined && Number.isFinite(actualNotionalUsd)) {
      this.db
        .prepare(`UPDATE reservations SET status = 'COMMITTED', notional_usd = ?, updated_at_ms = ? WHERE reservation_id = ?`)
        .run(actualNotionalUsd, nowMs, reservationId);
    } else {
      this.db
        .prepare(`UPDATE reservations SET status = 'COMMITTED', updated_at_ms = ? WHERE reservation_id = ?`)
        .run(nowMs, reservationId);
    }
  }

  rollback(reservationId: string): void {
    this.db
      .prepare(`UPDATE reservations SET status = 'ROLLED_BACK', updated_at_ms = ? WHERE reservation_id = ?`)
      .run(Date.now(), reservationId);
  }

  getDailySummary(mandateId: string, nowMs = Date.now()): { usedDailyNotionalUsd: number; activeOrdersLastMinute: number } {
    const day = this.utcDay(nowMs);
    const windowStartMs = nowMs - 60_000;
    const dailyRow = this.db
      .prepare(
        `SELECT COALESCE(SUM(notional_usd), 0) AS total FROM reservations
         WHERE mandate_id = ? AND day_utc = ? AND status IN ('RESERVED', 'COMMITTED')`
      )
      .get(mandateId, day) as { total: number };
    const rateRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM reservations
         WHERE mandate_id = ? AND status IN ('RESERVED', 'COMMITTED') AND created_at_ms >= ?`
      )
      .get(mandateId, windowStartMs) as { cnt: number };
    return {
      usedDailyNotionalUsd: Number(dailyRow?.total ?? 0),
      activeOrdersLastMinute: Number(rateRow?.cnt ?? 0),
    };
  }

  close(): void {
    this.db.close();
  }
}
