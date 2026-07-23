import type { Transcript } from "../types/transcript.js";

/**
 * Merge é ordenação por t_start — o Discord já dá a diarização de graça via
 * streams separados por usuário (MVP.md §8).
 */
export function mergeTranscript(transcript: Transcript): Transcript {
  return { segments: [...transcript.segments].sort((a, b) => a.t_start - b.t_start) };
}

function formatTimestamp(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** Formato texto pro prompt do Claude (Projeto-Completo.md §8.2). */
export function transcriptToPromptText(transcript: Transcript): string {
  return transcript.segments
    .map((s) => `[${formatTimestamp(s.t_start)}] ${s.display_name}: ${s.text}`)
    .join("\n");
}
