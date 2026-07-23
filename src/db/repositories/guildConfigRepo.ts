import { db } from "../client.js";

export interface GuildConfig {
  guild_id: string;
  output_channel_id: string | null;
  maintainer_role_id: string | null;
  created_at: string;
  updated_at: string;
}

export const guildConfigRepo = {
  get(guildId: string): GuildConfig | undefined {
    return db.prepare("SELECT * FROM guild_config WHERE guild_id = ?").get(guildId) as GuildConfig | undefined;
  },

  ensure(guildId: string): GuildConfig {
    const existing = this.get(guildId);
    if (existing) return existing;
    db.prepare("INSERT INTO guild_config (guild_id) VALUES (?)").run(guildId);
    return this.get(guildId)!;
  },

  setOutputChannel(guildId: string, channelId: string): void {
    this.ensure(guildId);
    db.prepare(
      "UPDATE guild_config SET output_channel_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE guild_id = ?"
    ).run(channelId, guildId);
  },

  setMaintainerRole(guildId: string, roleId: string): void {
    this.ensure(guildId);
    db.prepare(
      "UPDATE guild_config SET maintainer_role_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE guild_id = ?"
    ).run(roleId, guildId);
  },
};
