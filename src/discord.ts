import type { Access } from "./access";
import type { Config } from "./config";

export function discord(
  config: NonNullable<Config["discord"]>,
  access: Access,
  token: string,
  sdk: typeof import("discord.js") = require("discord.js"),
) {
  const {
    Client,
    GatewayIntentBits,
    MessageFlags,
    ApplicationCommandOptionType,
  } = sdk;
  let client: import("discord.js").Client;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 5000;
  let registered = false;
  let loggingIn = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const rolePriority = Object.keys(config.roles).some(
    (id) => id !== config.guildId,
  );
  const needsMember = Boolean(
    config.requireMember || config.allowedRoles?.length || rolePriority,
  );
  let limitedUntil = 0;
  let globalUntil = 0;
  let pacing: { id: string; since: number } | undefined;
  let offset = Date.now() - access.now();
  let generation = 0;
  const create = () =>
    new Client({
      intents: [GatewayIntentBits.Guilds],
      makeCache: sdk.Options.cacheWithLimits({
        ...sdk.Options.DefaultMakeCacheSettings,
        UserManager: 512,
      }),
      rest: restOptions(),
    });
  function restOptions(): NonNullable<
    import("discord.js").ClientOptions["rest"]
  > {
    const version = ++generation;
    return {
      timeout: 5000,
      retries: 1,
      rejectOnRateLimit: ({ route }) =>
        version !== generation ||
        (loggingIn && route === "/gateway/bot") ||
        route.endsWith("/commands"),
      async makeRequest(url, init) {
        if (!active || version !== generation)
          throw Error("Discord request retired");
        if (pacing && url.endsWith("/members/" + pacing.id)) {
          const id = pacing.id;
          const elapsed = waitingTime(id, access.now());
          waits.set(id, elapsed);
          pacing = undefined;
        }
        const response = await sdk.DefaultRestOptions.makeRequest(url, init);
        if (
          active &&
          response.status === 429 &&
          (response.headers.has("x-ratelimit-global") ||
            url.includes("/members/"))
        ) {
          const seconds = Number(
            response.headers.get("retry-after") ??
              response.headers.get("x-ratelimit-reset-after"),
          );
          if (Number.isFinite(seconds) && seconds > 0) {
            offline();
            const until = access.now() + seconds * 1000;
            limitedUntil = Math.max(limitedUntil, until);
            if (response.headers.has("x-ratelimit-global"))
              globalUntil = Math.max(globalUntil, until);
            recover();
          }
        }
        return response;
      },
    };
  }
  const pending = new Map<string, Promise<void>>();
  const due = new Map<string, number>();
  const waits = new Map<string, number>();
  let active = true;
  let onlineSince: number | undefined;
  function waitingTime(id: string, now: number) {
    const elapsed = waits.get(id) ?? 0;
    const paced = pacing?.id === id;
    const ready = paced ? pacing?.since : due.get(id);
    if (
      onlineSince === undefined ||
      ready === undefined ||
      (pending.has(id) && !paced)
    )
      return elapsed;
    return elapsed + Math.max(0, now - Math.max(ready, onlineSince));
  }
  function offline() {
    if (onlineSince === undefined) return;
    const now = access.now();
    for (const id of due.keys()) {
      const elapsed = waitingTime(id, now);
      if (elapsed) waits.set(id, elapsed);
    }
    onlineSince = undefined;
  }
  function recover() {
    if (client.isReady() && availableGuild())
      onlineSince ??= Math.max(access.now(), limitedUntil);
  }
  let shardOffline = false;
  function availableGuild() {
    if (shardOffline) return undefined;
    const guild = client.guilds.cache.get(config.guildId);
    return guild?.available ? guild : undefined;
  }
  let regular: string[] = [];
  let provisional: string[] = [];
  let turn = 0;
  function drain() {
    while (
      active &&
      pending.size === 0 &&
      (regular.length || provisional.length)
    ) {
      const urgent = provisional.length && (!regular.length || turn < 2);
      const id = (urgent ? provisional : regular).pop()!;
      turn = (turn + 1) % 3;
      void refresh(id);
    }
  }
  function refresh(id: string) {
    if (
      !needsMember ||
      access.now() < limitedUntil ||
      !active ||
      !client.isReady() ||
      (due.get(id) ?? 0) > access.now()
    )
      return;
    if (pending.has(id)) return pending.get(id);
    if (pending.size > 0) return;
    const guild = availableGuild();
    if (!guild) return;
    const at = access.now();
    waits.set(id, waitingTime(id, at));
    const version = generation;
    const work = guild.members
      .fetch({ user: id, force: true, cache: false })
      .then((member) => {
        if (!active || version !== generation) return;
        const rank = Math.max(
          0,
          ...member.roles.cache.map((role) =>
            role.id === config.guildId ? 0 : (config.roles[role.id] ?? 0),
          ),
        );
        access.cache(
          id,
          rank,
          member.roles.cache.map((role) => role.id),
          waitingTime(id, access.now()),
        );
        due.set(id, access.now() + 30000);
      })
      .catch((error) => {
        if (!active || version !== generation) return;
        if (error?.code === 10007) access.cache(id, 0);
        else console.warn("R Queue: role check failed. Retrying shortly.");
        due.set(id, access.now() + (error?.code === 10007 ? 10000 : 3000));
      })
      .finally(() => {
        if (version !== generation) return;
        if (pacing?.id === id) pacing = undefined;
        pending.delete(id);
        drain();
      });
    pending.set(id, work);
    return work;
  }
  function checking(id: string) {
    return (
      needsMember &&
      active &&
      client.isReady() &&
      Boolean(availableGuild()) &&
      !access.cached(id)
    );
  }
  function dueNow(id: string) {
    return (
      access.now() >= limitedUntil &&
      checking(id) &&
      (due.get(id) ?? 0) <= access.now()
    );
  }
  function destroy() {
    void client
      .destroy()
      .catch(() => console.warn("R Queue: Discord shutdown failed"));
  }
  function watch(rest: import("discord.js").REST) {
    rest.on("rateLimited", ({ url }) => {
      if (!active || client.rest !== rest || pacing) return;
      for (const id of pending.keys()) {
        if (url.endsWith("/members/" + id))
          pacing = { id, since: access.now() };
      }
    });
  }
  function checkClock() {
    if (!active || !client.isReady()) return;
    const next = Date.now() - access.now();
    const rollback = offset - next > 1000;
    offset = next;
    if (!rollback) return;
    offline();
    const old = client.rest;
    client.rest = new sdk.REST(restOptions()).setToken(client.token ?? token);
    watch(client.rest);
    old.clearHashSweeper();
    old.clearHandlerSweeper();
    pending.clear();
    pacing = undefined;
    recover();
    console.warn(
      "R Queue: reset Discord request timing after a clock rollback.",
    );
  }
  function login() {
    shardOffline = false;
    offset = Date.now() - access.now();
    loggingIn = true;
    client = create();
    const current = client;
    watch(current.rest);
    function unavailable(guild: { id: string }) {
      if (active && current === client && guild.id === config.guildId)
        offline();
    }
    function available(guild: { id: string }) {
      if (active && current === client && guild.id === config.guildId)
        recover();
    }
    client.on("guildUnavailable", unavailable);
    client.on("guildDelete", unavailable);
    client.on("guildAvailable", available);
    client.on("guildCreate", available);
    function connection(id: number | undefined, connected: boolean) {
      if (!active || current !== client) return;
      const shard = current.guilds.cache.get(config.guildId)?.shardId;
      if (id !== undefined && shard !== undefined && shard !== id) return;
      shardOffline = !connected;
      if (connected) recover();
      else offline();
      return true;
    }
    client.on("shardDisconnect", (event, id) => {
      if (connection(id, false))
        console.error(
          `R Queue: Discord disconnected (code ${event.code}). Check the bot credentials and gateway settings, then restart R Queue.`,
        );
    });
    client.on("shardReconnecting", (id) => connection(id, false));
    client.on("shardResume", (id) => connection(id, true));
    client.on("shardReady", (id) => connection(id, true));
    client.on("clientReady", () => connection(undefined, true));
    client.once("clientReady", (ready) => {
      delay = 5000;
      async function register(wait: number) {
        if (!active || client !== ready) return;
        checkClock();
        const remaining = Math.max(
          globalUntil - access.now(),
          ready.rest.globalRemaining <= 0
            ? ready.rest.globalReset - Date.now()
            : 0,
        );
        if (remaining > 0) {
          retry = setTimeout(() => void register(wait), Math.ceil(remaining));
          return;
        }
        try {
          await ready.application.commands.create(
            {
              name: "link",
              description: "Link your ArcaneMP account to R Queue",
              options: [
                {
                  type: ApplicationCommandOptionType.String,
                  name: "code",
                  description: "Code shown by the queue or /rqueue",
                  required: true,
                },
              ],
            },
            config.guildId,
          );
          if (!active || client !== ready) return;
          registered = true;
          console.log("R Queue: Discord link command ready");
        } catch (error) {
          if (!active || client !== ready) return;
          const status = (error as { status?: number })?.status;
          if (
            status === 401 ||
            status === 403 ||
            status === 400 ||
            status === 404
          ) {
            console.error(
              "R Queue: unable to register /link. Check guild and bot permissions, then restart.",
            );
            return;
          }
          const pause = Math.max(
            wait,
            globalUntil - access.now(),
            Number((error as { retryAfter?: number })?.retryAfter) || 0,
          );
          console.warn(
            "R Queue: retrying /link registration in " +
              Math.ceil(pause / 1000) +
              "s.",
          );
          retry = setTimeout(
            () => void register(Math.min(wait * 2, 60000)),
            pause,
          );
        }
      }
      void register(5000);
    });
    client.on("interactionCreate", async (action) => {
      if (
        !active ||
        !action.isChatInputCommand() ||
        action.commandName !== "link" ||
        action.guildId !== config.guildId
      )
        return;
      let content = "Link failed. Please try again.";
      try {
        const code = action.options
          .getString("code", true)
          .trim()
          .toLowerCase();
        const linked = access.redeem(code, action.user.id);
        if (linked) {
          console.log("R Queue", JSON.stringify({ event: "link" }));
          due.delete(action.user.id);
          void refresh(action.user.id);
        }
        content = linked
          ? needsMember
            ? "Account linked. Checking your roles."
            : "Account linked."
          : "Code expired or account already linked.";
      } catch {
        console.error("R Queue: Discord link failed");
      }
      if (!active || action.replied || action.deferred) return;
      try {
        await action.reply({ flags: MessageFlags.Ephemeral, content });
      } catch {
        console.error("R Queue: Discord link reply failed");
      }
    });
    client.on("error", () => console.error("R Queue: Discord client error"));
    void client.login(token).then(
      () => {
        loggingIn = false;
      },
      (error) => {
        loggingIn = false;
        if (!active) return;
        destroy();
        if (
          error?.code === "TokenInvalid" ||
          error?.status === 401 ||
          error?.code === 4004
        ) {
          console.error(
            "R Queue: invalid Discord token. Correct it and restart.",
          );
          return;
        }
        const wait = Math.max(
          delay,
          limitedUntil - access.now(),
          Number(error?.retryAfter) || 0,
        );
        console.warn(
          "R Queue: Discord login failed. Retrying in " +
            Math.ceil(wait / 1000) +
            "s.",
        );
        timer = setTimeout(login, wait);
        delay = Math.min(60000, delay * 2);
      },
    );
  }
  login();
  return {
    refresh,
    rolePriority,
    health() {
      const guild = availableGuild();
      const roles = new Set([
        ...Object.keys(config.roles),
        ...(config.allowedRoles ?? []),
      ]);
      return {
        connected: client.isReady() && !shardOffline,
        guild: !!guild,
        registered,
        limited: limitedUntil > access.now(),
        missingRoles: guild
          ? [...roles].filter((id) => !guild.roles?.cache.has(id))
          : [],
      };
    },
    checking,
    lookup(id: string) {
      const now = access.now();
      if (!due.has(id)) {
        due.set(id, now);
        recover();
      }
      return { waited: waitingTime(id, now) };
    },
    backlogged: (id: string) => dueNow(id) && !pending.has(id),
    ready: () =>
      active && registered && client.isReady() && Boolean(availableGuild()),
    scan(
      ids: string[],
      inherited: string[] = [],
      overflow = new Set<string>(),
    ) {
      checkClock();
      if (!needsMember) return false;
      regular = [];
      provisional = [];
      const waiting = new Set([...ids, ...inherited]);
      for (const id of waits.keys())
        if (!waiting.has(id) && !pending.has(id)) waits.delete(id);
      for (const [key, until] of due)
        if (until <= access.now() && !waiting.has(key)) due.delete(key);
      const now = access.now();
      for (const id of waiting) if (!due.has(id)) due.set(id, now);
      if (!active || !client.isReady() || !availableGuild()) {
        offline();
        return false;
      }
      recover();
      const eligible = [...waiting].filter(
        (id) => !pending.has(id) && (due.get(id) ?? 0) <= now,
      );
      eligible.sort((a, b) => (due.get(a) ?? 0) - (due.get(b) ?? 0));
      for (const id of eligible.reverse())
        (overflow.has(id) ? provisional : regular).push(id);
      drain();
      return ids.some(dueNow);
    },
    stop() {
      active = false;
      clearTimeout(timer);
      clearTimeout(retry);
      destroy();
    },
  };
}
