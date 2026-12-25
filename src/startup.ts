import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseEnv } from "node:util";
import { z } from "zod";
import { Access } from "./access";
import { settings } from "./config";
import type { discord } from "./discord";

const dir = resolve("data", "r-queue");
const file = resolve(dir, "config.json");
const records = resolve(dir, "access.json");
const marker = resolve(dir, "initialized");
const host = resolve("server.json");
const server = z.object({
  maxplayers: z.number().int().positive().max(10000),
  "pending-connections": z.number().int().positive().default(32),
});
export const elapsed = () => performance.now();

class SetupError extends Error {}
function read(path: string) {
  try {
    return readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  } catch {
    throw new SetupError(
      "Cannot read " + path + ". Check the server directory and permissions.",
    );
  }
}
function parse(path: string, raw: string) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new SetupError(
      "Invalid JSON in " + path + ". Check commas and quotes.",
    );
  }
}
function discordToken() {
  const token = process.env.R_QUEUE_DISCORD_TOKEN?.trim();
  if (token) return token;
  const file = resolve(".env");
  if (!existsSync(file)) return;
  try {
    return parseEnv(read(file)).R_QUEUE_DISCORD_TOKEN?.trim() || undefined;
  } catch {
    throw new SetupError(
      "Cannot read .env beside server.json. Check the file and permissions.",
    );
  }
}
function storage() {
  try {
    accessSync(dir, constants.W_OK);
    if (existsSync(records))
      accessSync(records, constants.R_OK | constants.W_OK);
  } catch {
    throw new SetupError(
      "Check read and write permissions on data/r-queue and access.json.",
    );
  }
}
function loadAccess() {
  if (!existsSync(records))
    throw new SetupError("Missing access.json. Stop and restore a backup.");
  try {
    return new Access(records, elapsed, Date.now, true);
  } catch {
    throw new SetupError(
      "Cannot load data/r-queue/access.json. Check permissions, JSON and duplicate grants or links or restore a backup.",
    );
  }
}
export function problem(error: unknown) {
  return error instanceof SetupError
    ? error.message
    : "Unexpected startup failure. Check data/r-queue permissions and server configuration.";
}
export function load() {
  const rawHost = read(host);
  const result = server.safeParse(parse(host, rawHost));
  if (!result.success)
    throw new SetupError(
      "Set maxplayers (1-10000) and pending-connections (positive integer) in server.json.",
    );
  const capacity = result.data.maxplayers;
  if (!existsSync(file)) {
    if (existsSync(dir))
      throw new SetupError(
        "Missing data/r-queue/config.json. Restore the configuration or copy a preset.",
      );
    mkdirSync(dir, { recursive: true });
    const { capacity: _, ...defaults } = settings.parse({ capacity });
    writeFileSync(file, JSON.stringify(defaults, null, 2) + "\n", {
      flag: "wx",
    });
  }
  const raw = read(file);
  const input = parse(file, raw);
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new SetupError("Use a JSON object in data/r-queue/config.json.");
  const parsed = settings.safeParse({ capacity, ...input });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue.path.slice(0, 2);
    if (issue.code === "custom") {
      const field = path.length ? " field " + path.join(".") : "";
      throw new SetupError(
        "Invalid config.json" + field + ". " + issue.message + ".",
      );
    }
    if (issue.code === "unrecognized_keys") {
      const key = issue.keys[0];
      path.push(
        /^[a-zA-Z][a-zA-Z0-9_-]{0,48}$/.test(key) ? key : "unknown key",
      );
    }
    const field = path.join(".") || "settings";
    throw new SetupError(
      "Invalid config.json field " +
        field +
        ". Check unknown keys, types, reserved seats and Discord ID placeholders.",
    );
  }
  const config = parsed.data;
  if (config.capacity !== capacity)
    throw new SetupError(
      "config.json capacity must match server.json maxplayers. Remove capacity to follow maxplayers.",
    );
  const token = config.discord ? discordToken() : undefined;
  storage();
  if (!existsSync(marker) && !existsSync(records))
    writeFileSync(records, JSON.stringify({ links: {}, grants: [] }), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  const access = loadAccess();
  if (!existsSync(marker))
    writeFileSync(marker, "1\n", { flag: "wx", flush: true });
  const required = config.maxWaiting + config.overflow + capacity;
  const pool = result.data["pending-connections"];
  const warning =
    pool < required
      ? "Set pending-connections in server.json to at least " +
        required +
        " (currently " +
        pool +
        ")."
      : undefined;
  const rules = config.discord;
  const policy = rules?.allowedRoles?.length
    ? "role restricted"
    : rules?.requireMember
      ? "guild member"
      : rules?.requireLink
        ? "linked"
        : "public";
  function doctor(bot?: ReturnType<typeof discord>) {
    const lines = [
      "OK capacity " +
        capacity +
        ", reserved " +
        config.reserved +
        ", access " +
        policy,
      warning
        ? "WARN " + warning
        : "OK pending-connections " + pool + " (need " + required + ")",
    ];
    try {
      if (read(file) !== raw || read(host) !== rawHost)
        lines.push("WARN Configuration changed on disk. Restart to apply.");
      storage();
      const counts = access.counts();
      if (!existsSync(marker))
        throw new SetupError(
          "Missing initialization marker. Check your backup.",
        );
      loadAccess();
      lines.push(
        "OK storage permissions and format, links " +
          counts.links +
          ", grant records " +
          counts.grants,
      );
    } catch (error) {
      lines.push("FAIL " + problem(error));
    }
    if (rules) {
      const state = bot?.health();
      if (!token)
        lines.push(
          "FAIL Set R_QUEUE_DISCORD_TOKEN in the server environment or .env and restart.",
        );
      else if (!state?.connected)
        lines.push("FAIL Discord disconnected. Check login and network.");
      else if (!state.guild)
        lines.push(
          "FAIL Discord guild unavailable. Check guildId and bot membership.",
        );
      else {
        lines.push(
          state.registered
            ? "OK Discord guild and /link ready"
            : "WARN /link unavailable. Check command permissions and retry logs.",
        );
        if (state.missingRoles.length)
          lines.push(
            "FAIL Check Discord role IDs " + state.missingRoles.join(", "),
          );
        if (state.limited)
          lines.push("WARN Discord rate limit active. Wait for retry.");
      }
    } else lines.push("OK Discord disabled");
    return lines;
  }
  return { config, access, warning, doctor, token };
}
