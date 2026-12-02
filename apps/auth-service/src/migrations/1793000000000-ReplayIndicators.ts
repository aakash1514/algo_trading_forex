import { MigrationInterface, QueryRunner } from 'typeorm';

// Built-in indicators on the replay chart (plan docs/plans/replay-indicators.md): each
// session saves its list of indicators and their settings. Additive only: one new table.
// - One row per session (no row: no indicators). The list is read and written whole, as
//   jsonb validated by replay-service (@forexedge/common/replay-indicators); the CHECK is
//   a backstop for its shape and the 20-per-session limit.
// - version: a save names the version it edited, and a stale one is refused (two tabs).
// - ON DELETE CASCADE: the previous release deletes an ENDED session without knowing this
//   table, and must still succeed after a rollback. The current release deletes the row
//   itself first (REPLAY_SESSION_CHILD_TABLES).
// - forexedge_replay_writer gets SELECT, INSERT, UPDATE, DELETE on this table only.
export class ReplayIndicators1793000000000 implements MigrationInterface {
  name = 'ReplayIndicators1793000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE replay_session_indicators (
        session_id uuid PRIMARY KEY REFERENCES replay_sessions(id) ON DELETE CASCADE,
        indicators jsonb NOT NULL
          CONSTRAINT replay_session_indicators_list_check
          CHECK (jsonb_typeof(indicators) = 'array' AND jsonb_array_length(indicators) <= 20),
        version integer NOT NULL CONSTRAINT replay_session_indicators_version_check CHECK (version >= 1),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON replay_session_indicators TO forexedge_replay_writer`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE replay_session_indicators`);
  }
}
