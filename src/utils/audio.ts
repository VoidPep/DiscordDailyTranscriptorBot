/**
 * PCM helpers. Discord voice receive entrega Opus decodificado em PCM 48kHz
 * estéreo, 16-bit signed LE. Whisper quer 16kHz mono.
 */

const SRC_RATE = 48_000;
const SRC_CHANNELS = 2;
const DST_RATE = 16_000;
const BYTES_PER_SAMPLE = 2;

/** Downsample PCM 48k estéreo -> 16k mono via decimação com média simples. */
export function stereo48kTo16kMono(input: Buffer): Buffer {
  const frameBytes = BYTES_PER_SAMPLE * SRC_CHANNELS;
  const totalFrames = Math.floor(input.length / frameBytes);
  const ratio = SRC_RATE / DST_RATE; // 3
  const outFrames = Math.floor(totalFrames / ratio);
  const out = Buffer.alloc(outFrames * BYTES_PER_SAMPLE);

  for (let i = 0; i < outFrames; i++) {
    const srcFrame = Math.floor(i * ratio);
    const offset = srcFrame * frameBytes;
    const left = input.readInt16LE(offset);
    const right = input.readInt16LE(offset + BYTES_PER_SAMPLE);
    const mono = Math.round((left + right) / 2);
    out.writeInt16LE(mono, i * BYTES_PER_SAMPLE);
  }

  return out;
}

/** Monta um WAV PCM 16-bit a partir de dados crus (já na sample rate/canais alvo). */
export function pcmToWav(pcm: Buffer, sampleRate = DST_RATE, channels = 1, bitDepth = 16): Buffer {
  const byteRate = (sampleRate * channels * bitDepth) / 8;
  const blockAlign = (channels * bitDepth) / 8;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // fmt chunk size (PCM)
  header.writeUInt16LE(1, 20); // audio format = PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

/** Duração em segundos de um buffer PCM 16-bit numa dada sample rate/canais. */
export function pcmDurationSeconds(pcm: Buffer, sampleRate = DST_RATE, channels = 1): number {
  const bytesPerSample = BYTES_PER_SAMPLE * channels;
  return pcm.length / bytesPerSample / sampleRate;
}
