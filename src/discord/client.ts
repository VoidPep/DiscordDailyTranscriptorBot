import { Client, GatewayIntentBits, Partials } from "discord.js";
import { generateDependencyReport } from "@discordjs/voice";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { dailyCommand } from "./commands/daily.js";

export function createDiscordClient(): Client {
  logger.info("Dependency report do @discordjs/voice:\n" + generateDependencyReport());

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    partials: [Partials.Channel],
  });

  client.once("ready", (c) => {
    logger.info({ tag: c.user.tag }, "Bot online");
  });

  client.on("interactionCreate", async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    if (interaction.commandName !== "daily") return;

    try {
      await dailyCommand.execute(interaction);
    } catch (err) {
      logger.error({ err }, "Erro não tratado ao executar /daily");
      const payload = { content: "❌ Deu erro inesperado. Chama o bot-maintainer.", ephemeral: true };
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
  });

  return client;
}

export async function bootDiscordClient(): Promise<Client> {
  const client = createDiscordClient();
  await client.login(env.DISCORD_TOKEN);
  return client;
}
