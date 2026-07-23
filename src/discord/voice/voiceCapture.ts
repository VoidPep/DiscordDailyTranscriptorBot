import fs from "node:fs";
import path from "node:path";
import type { VoiceConnection } from "@discordjs/voice";
import { EndBehaviorType } from "@discordjs/voice";
import prism from "prism-media";
import { stereo48kTo16kMono, pcmToWav, pcmDurationSeconds } from "../../utils/audio.js";
import type { AudioSegmentMeta } from "../../types/transcript.js";
import { childLogger } from "../../utils/logger.js";

const MIN_SEGMENT_SECONDS = 1; // descarta "uhum", "tá", tosse — MVP.md §6/§9

/**
 * Captura streams de voz por usuário (SSRC) numa sessão de daily.
 * Cada "turno de fala" (delimitado por AfterSilence) vira um segment_NNN.wav
 * em disco + metadados { userId, tStartMs, tEndMs }.
 *
 * Regra de ouro (MVP.md §6): nada de processamento pesado aqui. Só
 * decode Opus->PCM->downsample e escrita em disco — tudo leve, fora do
 * caminho crítico de heartbeat do gateway.
 */
export class VoiceCapture {
  private readonly log = childLogger({ mod: "voiceCapture", sessionId: this.sessionId });
  private readonly sessionStartMs = Date.now();
  private readonly segments: AudioSegmentMeta[] = [];
  private segmentCounter = 0;
  private stopped = false;

  constructor(
    private readonly connection: VoiceConnection,
    private readonly sessionId: string,
    private readonly audioDir: string,
    private readonly getDisplayName: (userId: string) => Promise<string>
  ) {
    fs.mkdirSync(this.audioDir, { recursive: true });
  }

  start(): void {
    this.connection.receiver.speaking.on("start", (userId) => {
      if (this.stopped) return;
      this.captureTurn(userId).catch((err) => this.log.error({ err, userId }, "Falha capturando turno de fala"));
    });
    this.log.info("Captura de voz iniciada");
  }

  stop(): AudioSegmentMeta[] {
    this.stopped = true;
    this.log.info({ segments: this.segments.length }, "Captura de voz encerrada");
    return this.segments;
  }

  getSegments(): AudioSegmentMeta[] {
    return this.segments;
  }

  private async captureTurn(userId: string): Promise<void> {
    const tStartMs = Date.now() - this.sessionStartMs;
    const opusStream = this.connection.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: 100 },
    });

    const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
    const chunks: Buffer[] = [];

    opusStream.pipe(decoder);
    decoder.on("data", (chunk: Buffer) => chunks.push(chunk));

    await new Promise<void>((resolve, reject) => {
      decoder.on("end", resolve);
      decoder.on("error", reject);
      opusStream.on("error", reject);
    });

    const tEndMs = Date.now() - this.sessionStartMs;
    const pcm48kStereo = Buffer.concat(chunks);
    if (pcm48kStereo.length === 0) return;

    const pcm16kMono = stereo48kTo16kMono(pcm48kStereo);
    const durationSeconds = pcmDurationSeconds(pcm16kMono);
    if (durationSeconds < MIN_SEGMENT_SECONDS) {
      this.log.debug({ userId, durationSeconds }, "Segmento descartado (curto demais)");
      return;
    }

    const index = this.segmentCounter++;
    const fileName = `segment_${String(index).padStart(4, "0")}_${userId}.wav`;
    const filePath = path.join(this.audioDir, fileName);
    fs.writeFileSync(filePath, pcmToWav(pcm16kMono, 16_000, 1));

    const meta: AudioSegmentMeta = {
      userId,
      displayName: await this.getDisplayName(userId),
      filePath,
      tStartMs,
      tEndMs,
    };
    this.segments.push(meta);
    this.log.debug({ userId, durationSeconds }, "Segmento gravado");
  }
}
