import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { assertUserId } from '@forexedge/common';
import { DrawingsDocument, validateDrawingsRequest } from '@forexedge/common/replay-drawings';
import { COMMISSION_PIPS_PER_SIDE } from '@forexedge/trading-sim';
import { PairContextService } from '../history/pair-context.service';

export const STALE_DRAWINGS = 'Drawings were changed in another tab';

// What the chart's Long/Short position tool needs to value a trade the way the order code
// does: the pair's contract spec from instruments (via PairContext, the same object orders
// and booking use) and the commission replay books. Read-only.
export interface ReplayContract {
  pair: string;               // 'EUR/USD'
  lotSize: number;            // instruments.lot_size
  pipSize: number;            // instruments.pip_size
  pipPoints: number;          // points per pip at the history's scale
  priceDecimals: number;      // historical_price_scale
  maxLeverage: number | null; // instruments.max_leverage
  commissionPipsPerSide: number;
}

// The drawings a replay session shows on its chart (plan docs/plans/replay-drawings.md):
// display only. Nothing here touches the clock, orders, positions or the socket.
//
// One row per session in replay_session_drawings (no row: none, version 0). Every query
// joins replay_sessions on id AND user_id, so another user's session is a 404. Any status
// may be edited, an ENDED one included (owner decision), and it needn't be the current one.
// The same shape as ReplayIndicatorsService (kept separate: each validates its own document).
@Injectable()
export class ReplayDrawingsService {
  constructor(private readonly dataSource: DataSource, private readonly pairs: PairContextService) {}

  async get(userId: string, sessionId: string): Promise<DrawingsDocument> {
    assertUserId(userId);
    const rows: { drawings: DrawingsDocument['drawings'] | null; version: number | null }[] =
      await this.dataSource.query(`
        SELECT d.drawings, d.version
          FROM replay_sessions s
          LEFT JOIN replay_session_drawings d ON d.session_id = s.id
         WHERE s.id = $1 AND s.user_id = $2
      `, [sessionId, userId]);
    if (rows.length === 0) throw new NotFoundException('No such replay session');
    return { version: rows[0].version ?? 0, drawings: rows[0].drawings ?? [] };
  }

  // Replaces the session's whole list, conditional on the version it was edited from: of
  // two tabs saving from the same version exactly one wins and the other gets a 409.
  async save(userId: string, sessionId: string, body: unknown): Promise<DrawingsDocument> {
    assertUserId(userId);
    const checked = validateDrawingsRequest(body);
    if ('errors' in checked) throw new BadRequestException(checked.errors);
    const { version, drawings } = checked.value;
    const json = JSON.stringify(drawings);

    return this.dataSource.transaction(async (manager) => {
      // The owner's session; KEY SHARE keeps it from being deleted until this commits,
      // without waiting on a playing session's clock updates
      const owned = await manager.query(
        `SELECT id FROM replay_sessions WHERE id = $1 AND user_id = $2 FOR KEY SHARE`, [sessionId, userId]);
      if (owned.length === 0) throw new NotFoundException('No such replay session');

      // (TypeORM's postgres query returns [rows, rowCount] for the update statement, rows for the insert)
      const written: { version: number }[] = version === 0
        ? await manager.query(`
            INSERT INTO replay_session_drawings (session_id, drawings, version)
            VALUES ($1, $2::jsonb, 1)
            ON CONFLICT (session_id) DO NOTHING
            RETURNING version
          `, [sessionId, json])
        : (await manager.query(`
            UPDATE replay_session_drawings
               SET drawings = $2::jsonb, version = version + 1, updated_at = now()
             WHERE session_id = $1 AND version = $3
            RETURNING version
          `, [sessionId, json, version]))[0];
      if (written.length !== 1) throw new ConflictException(STALE_DRAWINGS);
      return { version: written[0].version, drawings };
    });
  }

  // The session's pair, valued as the order code values it; any status, owner-scoped (404)
  async contract(userId: string, sessionId: string): Promise<ReplayContract> {
    assertUserId(userId);
    const rows: { pair: string }[] = await this.dataSource.query(
      `SELECT pair FROM replay_sessions WHERE id = $1 AND user_id = $2`, [sessionId, userId]);
    if (rows.length === 0) throw new NotFoundException('No such replay session');
    const ctx = await this.pairs.get(rows[0].pair);
    return {
      pair: ctx.pair,
      lotSize: ctx.lotSize,
      pipSize: ctx.pipSize,
      pipPoints: ctx.pipPoints,
      priceDecimals: ctx.priceDecimals,
      maxLeverage: ctx.maxLeverage,
      commissionPipsPerSide: COMMISSION_PIPS_PER_SIDE,
    };
  }
}
