import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { env } from "../config/env.js";

fs.mkdirSync(path.dirname(env.SQLITE_PATH), { recursive: true });

export const db = new Database(env.SQLITE_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
