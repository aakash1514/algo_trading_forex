import { MigrationInterface, QueryRunner } from 'typeorm';

// Research chat history (branch research-chat, plan docs/plans/research-chat.md). Additive only.
// - Schema research_chat holds everything the research agent writes: sections, conversations,
//   messages, and LangGraph's Postgres checkpointer tables (thread_id = conversation id). The
//   checkpointer's table names are generic (checkpoints, ...), so they get a schema of their own, and
//   the chat login's search_path is that schema only.
// - The checkpoint tables are exactly langgraph-checkpoint-postgres 3.1.2's MIGRATIONS (versions 0-9;
//   CREATE INDEX without CONCURRENTLY: a migration runs in a transaction and the tables are new).
//   checkpoint_migrations is filled with 0-9, so the saver's setup() would have nothing to do; the app
//   never calls it (the login can't CREATE anyway). A research-agent test fails when the saver's
//   MIGRATIONS change, so a dependency bump comes with a new migration.
// - sections -> conversations: the composite FK (section_id, user_id) keeps a chat in its owner's
//   sections only, and ON DELETE SET NULL (section_id) (PostgreSQL 15+) moves a deleted section's chats
//   to "No section" without ever deleting a chat.
// - Full-text search uses expression indexes (no stored tsvector column: nothing derived is stored).
// - forexedge_research_chat_writer (NOLOGIN) may SELECT, INSERT, UPDATE, DELETE these tables and
//   nothing else (no history, no users, no CREATE). The login forexedge_research_chat is its only
//   member, created by tools/ops/create-research-chat-db-user.ts (no password in a migration). Same
//   pattern as ReplayTables: the role is created only if missing (roles are cluster-wide), grants are
//   per database, down() drops what this migration created and keeps the role.
export const RESEARCH_CHAT_SCHEMA = 'research_chat';
export const RESEARCH_CHAT_WRITER_ROLE = 'forexedge_research_chat_writer';
export const RESEARCH_CHAT_TABLES = ['sections', 'conversations', 'messages'];
export const RESEARCH_CHECKPOINT_TABLES = ['checkpoints', 'checkpoint_blobs', 'checkpoint_writes'];
// len(langgraph.checkpoint.postgres.base.MIGRATIONS) - 1 for langgraph-checkpoint-postgres 3.1.2
export const CHECKPOINT_SCHEMA_VERSION = 9;

const S = RESEARCH_CHAT_SCHEMA;

export class ResearchChat1793500000000 implements MigrationInterface {
  name = 'ResearchChat1793500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE SCHEMA ${S}`);

    await queryRunner.query(`
      CREATE TABLE ${S}.sections (
        id         uuid         NOT NULL DEFAULT uuid_generate_v4() PRIMARY KEY,
        user_id    uuid         NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
        name       varchar(40)  NOT NULL CONSTRAINT sections_name_check CHECK (char_length(name) >= 1),
        created_at timestamptz  NOT NULL DEFAULT now(),
        updated_at timestamptz  NOT NULL DEFAULT now(),
        CONSTRAINT sections_id_user_unique UNIQUE (id, user_id)
      )
    `);
    await queryRunner.query(`CREATE INDEX sections_user ON ${S}.sections (user_id, created_at, id)`);

    await queryRunner.query(`
      CREATE TABLE ${S}.conversations (
        id         uuid         NOT NULL DEFAULT uuid_generate_v4() PRIMARY KEY,
        user_id    uuid         NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
        title      varchar(60)  NOT NULL CONSTRAINT conversations_title_check CHECK (char_length(title) >= 1),
        section_id uuid         NULL,
        pinned     boolean      NOT NULL DEFAULT false,
        archived   boolean      NOT NULL DEFAULT false,
        created_at timestamptz  NOT NULL DEFAULT now(),
        updated_at timestamptz  NOT NULL DEFAULT now(),
        CONSTRAINT conversations_section_fk FOREIGN KEY (section_id, user_id)
          REFERENCES ${S}.sections (id, user_id) ON DELETE SET NULL (section_id)
      )
    `);
    await queryRunner.query(
      `CREATE INDEX conversations_list ON ${S}.conversations (user_id, archived, pinned, updated_at DESC, id DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX conversations_section ON ${S}.conversations (user_id, section_id, updated_at DESC, id DESC)`,
    );
    await queryRunner.query(`CREATE INDEX conversations_title_fts ON ${S}.conversations USING gin (to_tsvector('english', title))`);
    await queryRunner.query(`COMMENT ON COLUMN ${S}.conversations.updated_at IS 'Time of the last question (orders the list)'`);

    await queryRunner.query(`
      CREATE TABLE ${S}.messages (
        id              uuid        NOT NULL DEFAULT uuid_generate_v4() PRIMARY KEY,
        conversation_id uuid        NOT NULL REFERENCES ${S}.conversations (id) ON DELETE CASCADE,
        role            varchar(9)  NOT NULL CONSTRAINT messages_role_check CHECK (role IN ('user', 'assistant')),
        content         text        NOT NULL,
        report          jsonb       NULL,
        status          varchar(9)  NOT NULL
          CONSTRAINT messages_status_check CHECK (status IN ('streaming', 'complete', 'stopped', 'error')),
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT messages_user_complete_check CHECK (role = 'assistant' OR (status = 'complete' AND report IS NULL))
      )
    `);
    await queryRunner.query(`CREATE INDEX messages_conversation ON ${S}.messages (conversation_id, created_at, id)`);
    await queryRunner.query(`CREATE INDEX messages_content_fts ON ${S}.messages USING gin (to_tsvector('english', content))`);
    await queryRunner.query(`COMMENT ON COLUMN ${S}.messages.report IS 'The research Report (claims, tool calls, data ranges, verification); assistant rows only'`);

    // langgraph-checkpoint-postgres 3.1.2 MIGRATIONS, versions 0-9 (base.py), in the schema
    await queryRunner.query(`CREATE TABLE ${S}.checkpoint_migrations (v INTEGER PRIMARY KEY)`);
    await queryRunner.query(`
      CREATE TABLE ${S}.checkpoints (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        parent_checkpoint_id TEXT,
        type TEXT,
        checkpoint JSONB NOT NULL,
        metadata JSONB NOT NULL DEFAULT '{}',
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE ${S}.checkpoint_blobs (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL,
        version TEXT NOT NULL,
        type TEXT NOT NULL,
        blob BYTEA,
        PRIMARY KEY (thread_id, checkpoint_ns, channel, version)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE ${S}.checkpoint_writes (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        channel TEXT NOT NULL,
        type TEXT,
        blob BYTEA NOT NULL,
        task_path TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
      )
    `);
    await queryRunner.query(`CREATE INDEX checkpoints_thread_id_idx ON ${S}.checkpoints (thread_id)`);
    await queryRunner.query(`CREATE INDEX checkpoint_blobs_thread_id_idx ON ${S}.checkpoint_blobs (thread_id)`);
    await queryRunner.query(`CREATE INDEX checkpoint_writes_thread_id_idx ON ${S}.checkpoint_writes (thread_id)`);
    await queryRunner.query(
      `INSERT INTO ${S}.checkpoint_migrations (v) SELECT generate_series(0, ${CHECKPOINT_SCHEMA_VERSION})`,
    );

    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${RESEARCH_CHAT_WRITER_ROLE}') THEN
          CREATE ROLE ${RESEARCH_CHAT_WRITER_ROLE} NOLOGIN;
        END IF;
      END
      $$
    `);
    const data = [...RESEARCH_CHAT_TABLES, ...RESEARCH_CHECKPOINT_TABLES].map((t) => `${S}.${t}`).join(', ');
    await queryRunner.query(`GRANT USAGE ON SCHEMA ${S} TO ${RESEARCH_CHAT_WRITER_ROLE}`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${data} TO ${RESEARCH_CHAT_WRITER_ROLE}`);
    await queryRunner.query(`GRANT SELECT ON ${S}.checkpoint_migrations TO ${RESEARCH_CHAT_WRITER_ROLE}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // DROP SCHEMA ... CASCADE also removes this database's grants on its objects; the role is kept
    await queryRunner.query(`DROP SCHEMA ${S} CASCADE`);
  }
}
