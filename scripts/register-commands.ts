import { REST, Routes } from "discord.js";
import { env } from "../src/config/env.js";
import { dailyCommand } from "../src/discord/commands/daily.js";
import { logger } from "../src/utils/logger.js";

const rest = new REST({ version: "10" }).setToken(env.DISCORD_TOKEN);
const body = [dailyCommand.data.toJSON()];

async function main() {
  if (env.DISCORD_DEV_GUILD_ID) {
    logger.info({ guildId: env.DISCORD_DEV_GUILD_ID }, "Registrando comandos na guild de dev (instantâneo)");
    await rest.put(Routes.applicationGuildCommands(env.DISCORD_CLIENT_ID, env.DISCORD_DEV_GUILD_ID), { body });
  } else {
    logger.info("Registrando comandos globalmente (propagação leva até ~1h)");
    await rest.put(Routes.applicationCommands(env.DISCORD_CLIENT_ID), { body });
  }
  logger.info("Comandos registrados.");
}

main().catch((err) => {
  logger.error({ err }, "Falha ao registrar comandos");
  process.exit(1);
});
