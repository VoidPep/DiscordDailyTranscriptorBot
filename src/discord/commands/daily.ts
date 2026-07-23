import { SlashCommandBuilder, ChannelType, type ChatInputCommandInteraction } from "discord.js";
import { sessionManager } from "../voice/sessionManager.js";
import { guildConfigRepo } from "../../db/repositories/guildConfigRepo.js";
import { childLogger } from "../../utils/logger.js";

const log = childLogger({ mod: "command:daily" });

const data = new SlashCommandBuilder()
  .setName("daily")
  .setDescription("Grava, transcreve e resume a daily do time")
  .addSubcommand((sub) => sub.setName("start").setDescription("Entra na sua call e começa a gravar a daily"))
  .addSubcommand((sub) => sub.setName("stop").setDescription("Encerra a gravação, processa e posta o resumo"))
  .addSubcommandGroup((group) =>
    group
      .setName("config")
      .setDescription("Configurações da daily (restrito ao bot-maintainer)")
      .addSubcommand((sub) =>
        sub
          .setName("canal")
          .setDescription("Define o canal de texto onde o resumo é publicado")
          .addChannelOption((opt) =>
            opt
              .setName("canal")
              .setDescription("Canal de texto de saída")
              .addChannelTypes(ChannelType.GuildText)
              .setRequired(true)
          )
      )
  );

async function handleStart(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = interaction.guild;
  const member = interaction.member;
  if (!guild || !member || !("voice" in member)) {
    await interaction.reply({ content: "Isso só funciona dentro de um servidor.", ephemeral: true });
    return;
  }

  const voiceChannel = member.voice.channel;
  if (!voiceChannel) {
    await interaction.reply({ content: "Entra numa call de voz primeiro, aí eu entro contigo.", ephemeral: true });
    return;
  }

  const config = guildConfigRepo.get(guild.id);
  if (!config?.output_channel_id) {
    await interaction.reply({
      content: "Nenhum canal de saída configurado ainda. Peça pro bot-maintainer rodar `/daily config canal:#x` primeiro.",
      ephemeral: true,
    });
    return;
  }

  if (sessionManager.isActive(guild.id)) {
    await interaction.reply({ content: "Já tem uma daily rolando aqui. Use `/daily stop` pra encerrar.", ephemeral: true });
    return;
  }

  try {
    const { participantCount } = await sessionManager.start({
      guild,
      voiceChannel,
      startedBy: interaction.user.id,
    });

    // LGPD (MVP.md §10): anúncio obrigatório, sem exceção, visível a todo mundo.
    await interaction.reply(
      `🔴 **Gravando daily** — ${participantCount} participante(s) em ${voiceChannel}.\n` +
        "Esta daily está sendo gravada e transcrita para gerar o resumo. Quando terminar, use `/daily stop`."
    );
  } catch (err) {
    log.error({ err }, "Falha ao iniciar daily");
    await interaction.reply({ content: `❌ ${(err as Error).message}`, ephemeral: true });
  }
}

async function handleStop(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: "Isso só funciona dentro de um servidor.", ephemeral: true });
    return;
  }

  await interaction.deferReply();

  try {
    const config = guildConfigRepo.get(guild.id);
    sessionManager.stop(guild.id);

    // A resposta deferida é só cortesia — a fonte de verdade é a mensagem de
    // progresso que o worker posta e edita no canal configurado (evita a
    // armadilha do token de interação expirar em 15min — MVP.md §5).
    const channelMention = config?.output_channel_id ? `<#${config.output_channel_id}>` : "o canal configurado";
    await interaction.editReply(`⏳ Processando a daily… acompanhe em ${channelMention}.`);
  } catch (err) {
    log.error({ err }, "Falha ao encerrar daily");
    await interaction.editReply(`❌ ${(err as Error).message}`);
  }
}

async function handleConfigCanal(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = interaction.guild;
  const member = interaction.member;
  if (!guild || !member || !("roles" in member)) {
    await interaction.reply({ content: "Isso só funciona dentro de um servidor.", ephemeral: true });
    return;
  }

  const isOwner = guild.ownerId === interaction.user.id;
  const config = guildConfigRepo.get(guild.id);
  const roleIds = "cache" in member.roles ? member.roles.cache : undefined;
  const hasConfiguredRole = config?.maintainer_role_id
    ? Boolean(roleIds?.has(config.maintainer_role_id))
    : false;
  // Sem role_id configurado ainda: fallback por nome, senão o time trava fora
  // do próprio bot no primeiro setup (MVP.md §5).
  const hasNamedFallbackRole = !config?.maintainer_role_id
    ? Boolean(roleIds?.some((r) => r.name.toLowerCase() === "bot-maintainer"))
    : false;

  if (!isOwner && !hasConfiguredRole && !hasNamedFallbackRole) {
    await interaction.reply({
      content: "Só o dono do servidor ou quem tem o cargo `bot-maintainer` pode configurar isso.",
      ephemeral: true,
    });
    return;
  }

  const channel = interaction.options.getChannel("canal", true);
  guildConfigRepo.setOutputChannel(guild.id, channel.id);
  await interaction.reply({ content: `✅ Canal de saída definido para <#${channel.id}>.`, ephemeral: true });
}

async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand();

  if (group === "config" && sub === "canal") {
    await handleConfigCanal(interaction);
    return;
  }
  if (sub === "start") {
    await handleStart(interaction);
    return;
  }
  if (sub === "stop") {
    await handleStop(interaction);
    return;
  }

  await interaction.reply({ content: "Subcomando desconhecido.", ephemeral: true });
}

export const dailyCommand = { data, execute };
