import fs from "node:fs";
import path from "node:path";
import { joinVoiceChannel, entersState, VoiceConnectionStatus, type VoiceConnection } from "@discordjs/voice";
import type { Guild, VoiceBasedChannel } from "discord.js";
import { env } from "../../config/env.js";
import { childLogger } from "../../utils/logger.js";
import { dailySessionRepo } from "../../db/repositories/dailySessionRepo.js";
import { jobRepo } from "../../db/repositories/jobRepo.js";
import { VoiceCapture } from "./voiceCapture.js";
import type { AudioSegmentMeta } from "../../types/transcript.js";

const log = childLogger({ mod: "sessionManager" });

interface ActiveSession {
  sessionId: string;
  connection: VoiceConnection;
  capture: VoiceCapture;
  displayNames: Map<string, string>;
}

/** No máximo uma sessão ativa por guild — enforced também no banco (índice único). */
class SessionManager {
  private readonly active = new Map<string, ActiveSession>();

  isActive(guildId: string): boolean {
    return this.active.has(guildId);
  }

  async start(input: { guild: Guild; voiceChannel: VoiceBasedChannel; startedBy: string }): Promise<{
    sessionId: string;
    participantCount: number;
  }> {
    const { guild, voiceChannel, startedBy } = input;

    if (this.active.has(guild.id)) {
      throw new Error("Já existe uma daily em andamento nessa guild.");
    }
    if (dailySessionRepo.getActiveForGuild(guild.id)) {
      throw new Error("Já existe uma daily em andamento nessa guild (registrada no banco).");
    }

    const session = dailySessionRepo.create({
      guildId: guild.id,
      voiceChannelId: voiceChannel.id,
      startedBy,
    });

    const connection = joinVoiceChannel({
      guildId: guild.id,
      channelId: voiceChannel.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: true,
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch (err) {
      connection.destroy();
      dailySessionRepo.markFailed(session.id, "Timeout entrando na call de voz");
      throw new Error(
        "Não consegui entrar na call em 20s. Se o motivo foi close code 4017, é rejeição por falta de suporte DAVE — avise o bot-maintainer."
      );
    }

    const displayNames = new Map<string, string>();
    for (const [, member] of voiceChannel.members) {
      displayNames.set(member.id, member.displayName);
    }

    const getDisplayName = async (userId: string): Promise<string> => {
      const cached = displayNames.get(userId);
      if (cached) return cached;
      try {
        const member = await guild.members.fetch(userId);
        displayNames.set(userId, member.displayName);
        return member.displayName;
      } catch {
        return userId;
      }
    };

    const audioDir = path.join(env.AUDIO_DIR, session.id);
    const capture = new VoiceCapture(connection, session.id, audioDir, getDisplayName);
    capture.start();

    this.active.set(guild.id, { sessionId: session.id, connection, capture, displayNames });
    log.info({ guildId: guild.id, sessionId: session.id }, "Sessão de daily iniciada");

    return { sessionId: session.id, participantCount: voiceChannel.members.size };
  }

  stop(guildId: string): { sessionId: string; segments: AudioSegmentMeta[] } {
    const session = this.active.get(guildId);
    if (!session) {
      throw new Error("Não há daily em andamento nessa guild.");
    }

    const segments = session.capture.stop();
    session.connection.destroy();
    this.active.delete(guildId);

    // Persistido em disco (não só em memória) — o worker roda desacoplado via polling
    // na tabela `job` e não pode depender do estado do processo do gateway.
    const audioDir = path.join(env.AUDIO_DIR, session.sessionId);
    fs.mkdirSync(audioDir, { recursive: true });
    fs.writeFileSync(path.join(audioDir, "manifest.json"), JSON.stringify({ segments }, null, 2));

    dailySessionRepo.markEnded(session.sessionId);
    jobRepo.enqueue(session.sessionId, "process_daily");

    log.info({ guildId, sessionId: session.sessionId, segments: segments.length }, "Sessão de daily encerrada, job enfileirado");

    return { sessionId: session.sessionId, segments };
  }
}

export const sessionManager = new SessionManager();
