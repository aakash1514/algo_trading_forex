import { MigrationInterface, QueryRunner } from 'typeorm';

// Drawings on the replay chart (plan docs/plans/replay-drawings.md): each session saves its
// list of drawings (lines, rectangles, Fibonacci, notes, the Long/Short position tool), as
// time/price anchors. Additive only: one new table, the same shape as replay_session_indicators.
// - One row per session (no row: no drawings). The list is read and written whole, as jsonb
//   validated by replay-service (@forexedge/common/replay-drawings); the CHECK is a backstop
//   for its shape and the 200-per-session limit.
// - version: a save names the version it edited, and a stale one is refused (two tabs).
// - ON DELETE CASCADE: the previous release deletes an ENDED session without knowing this
//   table, and must still succeed after a rollback. The current release deletes the row
//   itself first (REPLAY_SESSION_CHILD_TABLES).
// - forexedge_replay_writer gets SELECT, INSERT, UPDATE, DELETE on this table only.
export class ReplayDrawings1793100000000 implements MigrationInterface {
  name = 'ReplayDrawings1793100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE replay_session_drawings (
        session_id uuid PRIMARY KEY REFERENCES replay_sessions(id) ON DELETE CASCADE,
        drawings jsonb NOT NULL
          CONSTRAINT replay_session_drawings_list_check
          CHECK (jsonb_typeof(drawings) = 'array' AND jsonb_array_length(drawings) <= 200),
        version integer NOT NULL CONSTRAINT replay_session_drawings_version_check CHECK (version >= 1),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON replay_session_drawings TO forexedge_replay_writer`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE replay_session_drawings`);
  }
}
