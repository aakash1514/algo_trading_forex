import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { assertUserId } from '@forexedge/common';
import { IndicatorsDocument, validateIndicatorsRequest } from '@forexedge/common/replay-indicators';

export const STALE_INDICATORS = 'Indicators were changed in another tab';

// The indicators a replay session shows on its chart (plan docs/plans/replay-indicators.md):
// display settings only. Nothing here touches the clock, orders, positions or the socket;
// the browser computes the values from the bars it already has.
//
// One row per session in replay_session_indicators (no row: none, version 0). Every query
// joins replay_sessions on id AND user_id, so another user's session is a 404. Any status
// may be edited, an ENDED one included (owner decision), and it needn't be the current one.
@Injectable()
export class ReplayIndicatorsService {
  constructor(private readonly dataSource: DataSource) {}

  async get(userId: string, sessionId: string): Promise<IndicatorsDocument> {
    assertUserId(userId);
    const rows: { indicators: IndicatorsDocument['indicators'] | null; version: number | null }[] =
      await this.dataSource.query(`
        SELECT i.indicators, i.version
          FROM replay_sessions s
          LEFT JOIN replay_session_indicators i ON i.session_id = s.id
         WHERE s.id = $1 AND s.user_id = $2
      `, [sessionId, userId]);
    if (rows.length === 0) throw new NotFoundException('No such replay session');
    return { version: rows[0].version ?? 0, indicators: rows[0].indicators ?? [] };
  }

  // Replaces the session's whole list. The body names the version it was edited from; the
  // write is one statement conditional on that version, so of two tabs saving from the same
  // version exactly one wins and the other gets a 409 (it reloads and the user sees why).
  async save(userId: string, sessionId: string, body: unknown): Promise<IndicatorsDocument> {
    assertUserId(userId);
    const checked = validateIndicatorsRequest(body);
    if ('errors' in checked) throw new BadRequestException(checked.errors); // ('ok' needs strictNullChecks to narrow)
    const { version, indicators } = checked.value;
    const json = JSON.stringify(indicators);

    return this.dataSource.transaction(async (manager) => {
      // The owner's session; KEY SHARE keeps it from being deleted until this commits,
      // without waiting on a playing session's clock updates
      const owned = await manager.query(
        `SELECT id FROM replay_sessions WHERE id = $1 AND user_id = $2 FOR KEY SHARE`, [sessionId, userId]);
      if (owned.length === 0) throw new NotFoundException('No such replay session');

      // (TypeORM's postgres query returns [rows, rowCount] for the update statement, rows for the insert)
      const written: { version: number }[] = version === 0
        ? await manager.query(`
            INSERT INTO replay_session_indicators (session_id, indicators, version)
            VALUES ($1, $2::jsonb, 1)
            ON CONFLICT (session_id) DO NOTHING
            RETURNING version
          `, [sessionId, json])
        : (await manager.query(`
            UPDATE replay_session_indicators
               SET indicators = $2::jsonb, version = version + 1, updated_at = now()
             WHERE session_id = $1 AND version = $3
            RETURNING version
          `, [sessionId, json, version]))[0];
      if (written.length !== 1) throw new ConflictException(STALE_INDICATORS);
      return { version: written[0].version, indicators };
    });
  }
}
