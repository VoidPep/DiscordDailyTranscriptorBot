import { randomUUID } from "node:crypto";
import { db } from "../client.js";

export type DailySessionStatus = "recording" | "processing" | "done" | "failed" | "cancelled";

export interface DailySession {
  id: string;
  guild_id: string;
  voice_channel_id: string;
  started_by: string;
  started_at: string;
  ended_at: string | null;
  status: DailySessionStatus;
  raw_transcript: string | null;
  summary: string | null;
  summary_md: string | null;
  posted_channel_id: string | null;
  posted_message_id: string | null;
  progress_message_id: string | null;
  last_error: string | null;
}

export const dailySessionRepo = {
  create(input: { guildId: string; voiceChannelId: string; startedBy: string }): DailySession {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO daily_session (id, guild_id, voice_channel_id, started_by, started_at, status)
       VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'recording')`
    ).run(id, input.guildId, input.voiceChannelId, input.startedBy);
    return this.get(id)!;
  },

  get(id: string): DailySession | undefined {
    return db.prepare("SELECT * FROM daily_session WHERE id = ?").get(id) as DailySession | undefined;
  },

  getActiveForGuild(guildId: string): DailySession | undefined {
    return db
      .prepare("SELECT * FROM daily_session WHERE guild_id = ? AND status = 'recording'")
      .get(guildId) as DailySession | undefined;
  },

  markEnded(id: string): void {
    db.prepare(
      `UPDATE daily_session SET ended_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), status = 'processing' WHERE id = ?`
    ).run(id);
  },

  markCancelled(id: string): void {
    db.prepare(
      `UPDATE daily_session SET ended_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), status = 'cancelled' WHERE id = ?`
    ).run(id);
  },

  setProgressMessage(id: string, channelId: string, messageId: string): void {
    db.prepare("UPDATE daily_session SET posted_channel_id = ?, progress_message_id = ? WHERE id = ?").run(
      channelId,
      messageId,
      id
    );
  },

  saveResult(input: {
    id: string;
    rawTranscript: string;
    summary: string;
    summaryMd: string;
    postedMessageId?: string;
  }): void {
    db.prepare(
      `UPDATE daily_session
       SET status = 'done', raw_transcript = ?, summary = ?, summary_md = ?, posted_message_id = COALESCE(?, posted_message_id)
       WHERE id = ?`
    ).run(input.rawTranscript, input.summary, input.summaryMd, input.postedMessageId ?? null, input.id);
  },

  markFailed(id: string, error: string): void {
    db.prepare("UPDATE daily_session SET status = 'failed', last_error = ? WHERE id = ?").run(error, id);
  },
};
