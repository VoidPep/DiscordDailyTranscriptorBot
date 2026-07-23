export interface TranscriptSegment {
  user_id: string;
  display_name: string;
  t_start: number; // segundos, relativo ao início da sessão
  t_end: number;
  text: string;
}

export interface Transcript {
  segments: TranscriptSegment[];
}

/** Metadados de um segmento de áudio gravado em disco, antes de transcrever. */
export interface AudioSegmentMeta {
  userId: string;
  displayName: string;
  filePath: string;
  tStartMs: number;
  tEndMs: number;
}
