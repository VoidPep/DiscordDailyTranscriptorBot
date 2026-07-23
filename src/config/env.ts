import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  DISCORD_TOKEN: z.string().min(1, "DISCORD_TOKEN é obrigatório"),
  DISCORD_CLIENT_ID: z.string().min(1, "DISCORD_CLIENT_ID é obrigatório"),
  DISCORD_DEV_GUILD_ID: z.string().optional(),

  ANTHROPIC_API_KEY: z.string().min(1, "ANTHROPIC_API_KEY é obrigatório"),
  CLAUDE_MODEL: z.string().default("claude-sonnet-5"),

  WHISPER_SERVICE_URL: z.string().url().default("http://localhost:8000"),

  SQLITE_PATH: z.string().default("./data/db/daily.db"),
  AUDIO_DIR: z.string().default("./data/audio"),

  JOB_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(3000),
  WORKER_ID: z.string().default("worker-1"),

  LOG_LEVEL: z.string().default("info"),
});

export type Env = z.infer<typeof schema>;

function loadEnv(): Env {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Configuração inválida em .env:\n${issues}`);
  }
  return parsed.data;
}

export const env = loadEnv();
