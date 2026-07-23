-- Schema MVP (adaptado de MVP.md §7 / Projeto-Completo.md §7 para SQLite).
-- Ver Arquitetura.md ADR-003: SQLite no solo, SQL Server na infra corporativa,
-- por trás de um adapter — este arquivo é o lado SQLite.

CREATE TABLE IF NOT EXISTS guild_config (
    guild_id            TEXT NOT NULL PRIMARY KEY,
    output_channel_id   TEXT,
    maintainer_role_id  TEXT,
    created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS daily_session (
    id                   TEXT NOT NULL PRIMARY KEY,
    guild_id             TEXT NOT NULL REFERENCES guild_config(guild_id),
    voice_channel_id     TEXT NOT NULL,
    started_by           TEXT NOT NULL,
    started_at           TEXT NOT NULL,
    ended_at             TEXT,
    status               TEXT NOT NULL CHECK (status IN ('recording','processing','done','failed','cancelled')),
    raw_transcript       TEXT CHECK (raw_transcript IS NULL OR json_valid(raw_transcript)),
    summary              TEXT CHECK (summary IS NULL OR json_valid(summary)),
    summary_md           TEXT,
    posted_channel_id    TEXT,
    posted_message_id    TEXT,
    progress_message_id  TEXT,
    last_error           TEXT
);

CREATE INDEX IF NOT EXISTS ix_daily_session_guild_date ON daily_session (guild_id, started_at DESC);
CREATE INDEX IF NOT EXISTS ix_daily_session_status ON daily_session (status);

-- MVP: só uma sessão "recording" ativa por guild (Projeto-Completo.md §10.2).
CREATE UNIQUE INDEX IF NOT EXISTS ux_daily_session_one_active_per_guild
    ON daily_session (guild_id)
    WHERE status = 'recording';

CREATE TABLE IF NOT EXISTS job (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id    TEXT NOT NULL REFERENCES daily_session(id),
    type          TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('pending','running','done','failed')),
    attempts      INTEGER NOT NULL DEFAULT 0,
    max_attempts  INTEGER NOT NULL DEFAULT 3,
    locked_by     TEXT,
    locked_at     TEXT,
    last_error    TEXT,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS ix_job_pending ON job (status, created_at);
