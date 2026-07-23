import fs from "node:fs";
import path from "node:path";
import { env } from "../config/env.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import type { AudioSegmentMeta, Transcript, TranscriptSegment } from "../types/transcript.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ mod: "transcriber" });
const CONCURRENCY = 4;

interface WhisperResponse {
  text: string;
  language: string;
  language_probability: number;
  duration: number;
}

async function transcribeFile(filePath: string): Promise<string> {
  const buffer = fs.readFileSync(filePath);
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: "audio/wav" }), path.basename(filePath));

  const res = await fetch(`${env.WHISPER_SERVICE_URL}/transcribe`, { method: "POST", body: form });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Whisper service respondeu ${res.status}: ${body}`);
  }

  const data = (await res.json()) as WhisperResponse;
  return data.text.trim();
}

/** Transcreve todos os segmentos de uma sessão em paralelo (pool de N workers). */
export async function transcribeSegments(segments: AudioSegmentMeta[]): Promise<Transcript> {
  log.info({ count: segments.length }, "Transcrevendo segmentos");

  const results = await mapWithConcurrency(segments, CONCURRENCY, async (segment) => {
    try {
      const text = await transcribeFile(segment.filePath);
      return { segment, text };
    } catch (err) {
      log.error({ err, filePath: segment.filePath }, "Falha transcrevendo segmento — descartado");
      return { segment, text: "" };
    }
  });

  const transcriptSegments: TranscriptSegment[] = results
    .filter((r) => r.text.length > 0)
    .map(({ segment, text }) => ({
      user_id: segment.userId,
      display_name: segment.displayName,
      t_start: segment.tStartMs / 1000,
      t_end: segment.tEndMs / 1000,
      text,
    }));

  return { segments: transcriptSegments };
}
