/**
 * Fase 0 — Spike obrigatório (MVP.md §3).
 *
 * Script solto, sem arquitetura, só pra provar que dá pra:
 *   1. Entrar numa call real com selfDeaf:false
 *   2. Receber áudio Opus por usuário (SSRC) com DAVE (E2EE) ativo
 *   3. Decodificar pra PCM e gravar um .wav audível
 *
 * Se isso não funcionar, não adianta construir o resto — reavalie a stack
 * (plano B: py-cord) antes de gastar semanas. Ver Arquitetura.md §2.1 /
 * Projeto-Completo.md §2.1.
 *
 * Uso:
 *   1. Copie .env.example pra .env e preencha DISCORD_TOKEN
 *   2. Preencha SPIKE_GUILD_ID e SPIKE_VOICE_CHANNEL_ID no .env (ou exporte na shell)
 *   3. Entre na call de voz alvo com outra conta e fale por ~5s
 *   4. npm run spike-voice
 *   5. Abra spike-output/capture-<userId>.wav — dá pra ouvir? Vai. Não dá? Não vai.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import {
  joinVoiceChannel,
  entersState,
  VoiceConnectionStatus,
  EndBehaviorType,
  generateDependencyReport,
} from "@discordjs/voice";
import { Client, GatewayIntentBits } from "discord.js";
import prism from "prism-media";
import { pcmToWav, pcmDurationSeconds } from "../src/utils/audio.js";

const TOKEN = process.env.DISCORD_TOKEN;
const GUILD_ID = process.env.SPIKE_GUILD_ID;
const VOICE_CHANNEL_ID = process.env.SPIKE_VOICE_CHANNEL_ID;
const CAPTURE_SECONDS = Number(process.env.SPIKE_CAPTURE_SECONDS ?? 30);
const OUT_DIR = path.resolve("spike-output");

if (!TOKEN || !GUILD_ID || !VOICE_CHANNEL_ID) {
  console.error(
    "Faltando env vars. Defina DISCORD_TOKEN, SPIKE_GUILD_ID e SPIKE_VOICE_CHANNEL_ID (no .env ou na shell)."
  );
  process.exit(1);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

console.log("=== generateDependencyReport() ===");
console.log(generateDependencyReport());
console.log("===================================");

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

client.once("ready", async () => {
  console.log(`Logado como ${client.user?.tag}. Entrando na call ${VOICE_CHANNEL_ID}...`);

  const guild = await client.guilds.fetch(GUILD_ID!);
  const connection = joinVoiceChannel({
    guildId: GUILD_ID!,
    channelId: VOICE_CHANNEL_ID!,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: false, // crítico — com true (default) você recebe silêncio
    selfMute: true,
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  } catch (err) {
    console.error("Conexão de voz não ficou Ready em 20s.", err);
    console.error(
      "Se o close code foi 4017: o servidor rejeitou por falta de suporte DAVE. Ver Projeto-Completo.md §2.1."
    );
    process.exit(1);
  }

  console.log(`Conectado. Gravando o primeiro usuário que falar por ${CAPTURE_SECONDS}s...`);
  console.log("(fale algo na call agora)");

  const receiver = connection.receiver;
  let captured = false;

  receiver.speaking.on("start", (userId) => {
    if (captured) return;
    captured = true;
    console.log(`Usuário ${userId} começou a falar. Capturando...`);

    const opusStream = receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: 100 },
    });

    const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
    const chunks: Buffer[] = [];

    opusStream.pipe(decoder);
    decoder.on("data", (chunk: Buffer) => chunks.push(chunk));

    const finish = () => {
      const pcm = Buffer.concat(chunks);
      if (pcm.length === 0) {
        console.error(
          "Zero bytes de PCM capturados. Isso é o bug conhecido do @discordjs/voice <0.19.2 " +
            "no caminho de recepção com DAVE — confirme a versão instalada (`npm ls @discordjs/voice @snazzah/davey`)."
        );
        process.exit(1);
      }
      const wav = pcmToWav(pcm, 48_000, 2);
      const outPath = path.join(OUT_DIR, `capture-${userId}.wav`);
      fs.writeFileSync(outPath, wav);
      console.log(`Gravado: ${outPath} (${pcmDurationSeconds(pcm, 48_000, 2).toFixed(1)}s de áudio, ${pcm.length} bytes PCM)`);
      console.log("Abra o arquivo. Dá pra ouvir? Spike passou. Não dá? Não vai — reavalie a stack.");
      connection.destroy();
      client.destroy();
      process.exit(0);
    };

    decoder.on("end", finish);
    setTimeout(finish, CAPTURE_SECONDS * 1000);
  });

  setTimeout(() => {
    if (!captured) {
      console.error(`Ninguém falou em ${CAPTURE_SECONDS}s. Entre na call e fale algo, depois rode de novo.`);
      connection.destroy();
      client.destroy();
      process.exit(1);
    }
  }, CAPTURE_SECONDS * 1000 + 5000);
});

client.login(TOKEN);
