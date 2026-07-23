import { db } from "../client.js";

export type JobType = "process_daily";
export type JobStatus = "pending" | "running" | "done" | "failed";

export interface Job {
  id: number;
  session_id: string;
  type: JobType;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  locked_by: string | null;
  locked_at: string | null;
  last_error: string | null;
  created_at: string;
}

export const jobRepo = {
  enqueue(sessionId: string, type: JobType = "process_daily"): Job {
    const info = db
      .prepare("INSERT INTO job (session_id, type, status) VALUES (?, ?, 'pending')")
      .run(sessionId, type);
    return db.prepare("SELECT * FROM job WHERE id = ?").get(info.lastInsertRowid) as Job;
  },

  /** Reivindica o próximo job pendente de forma atômica (safe mesmo com N workers). */
  claimNext(workerId: string): Job | undefined {
    const claim = db.transaction(() => {
      const next = db
        .prepare("SELECT * FROM job WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1")
        .get() as Job | undefined;
      if (!next) return undefined;

      db.prepare(
        `UPDATE job SET status = 'running', locked_by = ?, locked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
         attempts = attempts + 1 WHERE id = ? AND status = 'pending'`
      ).run(workerId, next.id);

      return db.prepare("SELECT * FROM job WHERE id = ?").get(next.id) as Job;
    });

    return claim();
  },

  markDone(id: number): void {
    db.prepare("UPDATE job SET status = 'done' WHERE id = ?").run(id);
  },

  markFailed(id: number, error: string): void {
    const job = db.prepare("SELECT * FROM job WHERE id = ?").get(id) as Job;
    const status: JobStatus = job.attempts >= job.max_attempts ? "failed" : "pending";
    db.prepare("UPDATE job SET status = ?, last_error = ?, locked_by = NULL, locked_at = NULL WHERE id = ?").run(
      status,
      error,
      id
    );
  },
};
