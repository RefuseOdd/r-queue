import { controls } from "./control";
import { account, grant } from "./access";
import { load, elapsed, problem } from "./startup";
import { Queue } from "./queue";
import { discord } from "./discord";

let admit:
  ((connection: PendingConnection) => Promise<void> | void) | undefined;
let failure = "Starting";
Events.on("playerConnecting", (connection) =>
  admit
    ? admit(connection)
    : connection.reject("Admissions closed. Contact server staff."),
);
Events.on("consoleCommand", (command, args) => {
  if (command === "rqueue" && !admit)
    console.error(
      "R Queue CLOSED. " + failure + " Fix the problem and restart.",
    );
});
try {
  start(load());
} catch (error) {
  failure = problem(error);
  console.error("R Queue CLOSED. " + failure + " Fix the problem and restart.");
}
function activity(event: string, details: Record<string, unknown> = {}) {
  console.log("R Queue", JSON.stringify({ event, ...details }));
}
function start({
  config,
  access,
  warning,
  doctor,
  token,
}: ReturnType<typeof load>) {
  if (warning) console.warn("R Queue: " + warning);
  let bot: ReturnType<typeof discord> | undefined;
  if (config.discord) {
    if (token) {
      try {
        bot = discord(config.discord, access, token);
      } catch {
        console.error("R Queue: Discord unavailable");
      }
    } else console.warn("R Queue: missing R_QUEUE_DISCORD_TOKEN");
  }
  const hint = (id: string) =>
    bot?.ready() && !access.linked(id)
      ? " | Discord " + access.linkHint(id)
      : "";
  const queue = new Queue(
    config,
    (id, before) => access.rank(id, before),
    hint,
    (id) => {
      const link = access.linked(id);
      return Boolean(bot?.rolePriority && link && bot.checking(link));
    },
    (id) => access.admission(id, config.discord),
    (id) => {
      const link = access.linked(id);
      return Boolean(link && bot?.backlogged(link));
    },
    (id) => {
      const link = access.linked(id);
      return link ? bot?.lookup(link) : undefined;
    },
  );
  const control = controls(queue, access, config, () => doctor(bot), activity);
  const inherited = new Set<string>();
  for (const player of PlayerManager.getAll()) {
    const result = account.safeParse(player.accountId);
    if (!result.success) continue;
    const id = result.data;
    queue.connected(id, true);
    if (bot?.rolePriority && config.reserved && access.linked(id))
      inherited.add(id);
  }

  Events.on("playerConnected", (player) => {
    const id = account.safeParse(player.accountId);
    if (id.success) queue.connected(id.data);
  });
  Events.on("playerDisconnected", (player) => {
    const id = account.safeParse(player.accountId);
    if (!id.success) return;
    inherited.delete(id.data);
    queue.disconnected(id.data, elapsed());
  });
  Events.on("chatCommand", (player, _line, command) => {
    if (command.replace(/^\//, "").toLowerCase() !== "rqueue") return;
    const result = account.safeParse(player.accountId);
    if (!result.success) return;
    const id = result.data;
    player.sendChat(
      !bot?.ready()
        ? "Discord linking unavailable"
        : access.linked(id)
          ? "Already linked"
          : "Discord " + access.linkHint(id) + ". Keep this code private.",
    );
  });
  const timer = setInterval(() => {
    control.tick();
    access.prune();
    const lookups: string[] = [];
    for (const id of inherited) {
      const link = access.linked(id);
      if (link && !access.cached(link)) lookups.push(link);
      else {
        queue.restore(id);
        inherited.delete(id);
      }
    }
    const checking = bot?.scan(
      queue.ids().flatMap((id) => access.linked(id) ?? []),
      lookups,
      new Set(queue.provisional().flatMap((id) => access.linked(id) ?? [])),
    );
    queue.tick(elapsed(), checking);
  }, 500);
  Events.on("resourceStop", (name) => {
    if (name !== "r-queue") return;
    admit = undefined;
    control.stop();
    clearInterval(timer);
    queue.stop();
    bot?.stop();
  });

  function apply(input: unknown) {
    control.check();
    const value = grant.parse(input);
    if (value.source === "manual") throw Error("Reserved grant source");
    const result = access.apply(value);
    if (result === "applied")
      activity(value.active ? "grant" : "revoke", {
        source: value.source,
        revision: value.revision,
        priority: value.priority,
        expiresAt: value.expiresAt,
      });
    return result;
  }
  Exports.register("queue", {
    apply,
    status: () => {
      control.check();
      return queue.status();
    },
    rank: (id: string) => control.api.inspect(id).rank,
  });
  Exports.register("control", control.api);
  Events.on("consoleCommand", (command, args) => {
    if (command !== "rqueue" || !admit) return;
    const [verb, raw, amount, minutes] = args;
    try {
      const limit =
        verb === "grant"
          ? 4
          : ["why", "unlink", "revoke"].includes(verb)
            ? 2
            : 1;
      if (args.length > limit) throw Error();
      if (verb === "doctor")
        return console.log("R Queue", doctor(bot).join("\n"));
      if (verb === "pause" || verb === "resume") {
        control.pause(verb === "pause" ? null : 0);
      } else if (verb === "list")
        return console.log(JSON.stringify(queue.list(elapsed())));
      else if (verb === "why")
        return console.log(JSON.stringify(access.rank(account.parse(raw))));
      else if (verb === "unlink" || verb === "revoke") {
        if (!control.edit({ action: verb, id: raw }))
          return console.log(
            verb === "unlink" ? "No Discord link" : "No active manual grant",
          );
      } else if (verb === "grant") {
        control.edit({
          action: verb,
          id: raw,
          priority: Number(amount),
          minutes: minutes === undefined ? null : Number(minutes),
        });
      } else if (verb !== "status")
        return console.log(
          "rqueue doctor | status | list | pause | resume | why ID | unlink ID | grant ID PRIORITY [MINUTES] | revoke ID",
        );
      console.log("R Queue", JSON.stringify(queue.status()));
    } catch {
      console.error(
        "R Queue: command failed. Check parameters and data directory permissions.",
      );
    }
  });
  admit = (connection) => queue.join(connection, elapsed());
  console.log("R Queue ready, capacity " + config.capacity);
}
