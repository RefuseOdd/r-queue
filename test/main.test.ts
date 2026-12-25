import { performance } from "node:perf_hooks";
import test from "node:test";
import { buildSync } from "esbuild";
import assert from "node:assert/strict";
import { compileFunction } from "node:vm";
import { Options } from "discord.js";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";

function host(t: import("node:test").TestContext) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "rqueue-"));
  const events = new EventEmitter();
  const globals = {
    Events: events,
    PlayerManager: { getAll: () => [{ accountId: "" }] },
    Exports: { register: t.mock.fn() },
  };
  t.after(() => {
    events.emit("resourceStop", "r-queue");
    for (const key of Object.keys(globals))
      Reflect.deleteProperty(globalThis, key);
    process.chdir(cwd);
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });
  Object.assign(globalThis, globals);
  const bundle = buildSync({
    entryPoints: [join(cwd, "src/main.ts")],
    platform: "node",
    target: "node22",
    bundle: true,
    write: false,
    external: ["discord.js"],
  }).outputFiles[0].text;
  process.chdir(dir);
  writeFileSync(
    "server.json",
    JSON.stringify({ maxplayers: 2, "pending-connections": 260 }),
  );
  let time = 1000;
  t.mock.method(performance, "now", () => time);
  let wall = 7200000;
  t.mock.method(Date, "now", () => wall);
  t.mock.timers.enable({ apis: ["setInterval"] });
  return {
    events,
    globals,
    advance: () => {
      time += 3000;
      wall -= 3600000;
    },
    start(sdk?: unknown) {
      compileFunction(bundle, ["require"])((name: string) =>
        name === "discord.js" ? sdk : require(name),
      );
      return globals.Exports.register.mock.calls[0]?.arguments[1] as {
        status: () => {
          online: number;
          admitted: number;
          rejected: number;
          peakWaiting: number;
          admitting: number;
          paused: boolean;
          waiting: number;
        };
        rank: (id: string) => { priority: number };
        apply: (grant: unknown) => string;
      };
    },
  };
}
test("the resource ignores invalid chat identities and admits players across clock changes", (t) => {
  const { events, globals, start, advance } = host(t);
  const api = start();
  for (const accountId of [undefined, "", "invalid"]) {
    events.emit("playerConnected", { accountId });
    events.emit("playerDisconnected", { accountId });
  }
  assert.equal(api.status().online, 0);
  const sendChat = t.mock.fn();
  for (const accountId of [undefined, "", "invalid"])
    events.emit("chatCommand", { accountId, sendChat }, "", "/rqueue");
  assert.equal(sendChat.mock.callCount(), 0);
  events.emit(
    "chatCommand",
    { accountId: "ab".repeat(16), sendChat },
    "",
    "/rqueue",
  );
  assert.equal(sendChat.mock.callCount(), 1);
  assert.deepEqual(
    globals.Exports.register.mock.calls.map((c) => c.arguments[0]),
    ["queue", "control"],
  );
  for (const accountId of ["ab".repeat(16), "cd".repeat(16)]) {
    events.emit("playerConnecting", {
      accountId,
      isPending: () => true,
      update: () => {},
      reject: assert.fail,
    });
  }
  t.mock.timers.tick(500);
  assert.equal(api.status().admitting, 1);
  advance();
  t.mock.timers.tick(500);
  assert.equal(api.status().admitting, 2);
});
function discordHost(
  t: import("node:test").TestContext,
  settings: Record<string, unknown> = {},
  links: Record<string, string> = {},
  credentials: { env?: string; file?: string } = { env: "stub" },
) {
  const { events, start } = host(t);
  const guildId = "100000000000000001",
    user = "100000000000000002",
    role = "100000000000000003",
    accountId = "ab".repeat(16);
  mkdirSync("data/r-queue", { recursive: true });
  writeFileSync(
    "data/r-queue/config.json",
    JSON.stringify({
      capacity: 2,
      discord: { guildId, requireMember: true, roles: { [role]: 30 } },
      ...settings,
    }),
  );
  writeFileSync(
    "data/r-queue/access.json",
    JSON.stringify({ links, grants: [] }),
  );
  const token = process.env.R_QUEUE_DISCORD_TOKEN;
  t.after(() => {
    if (token === undefined) delete process.env.R_QUEUE_DISCORD_TOKEN;
    else process.env.R_QUEUE_DISCORD_TOKEN = token;
  });
  if (credentials.env === undefined) delete process.env.R_QUEUE_DISCORD_TOKEN;
  else process.env.R_QUEUE_DISCORD_TOKEN = credentials.env;
  if (credentials.file !== undefined) writeFileSync(".env", credentials.file);
  const login = t.mock.fn(async (_token: string) => {});
  const client = new EventEmitter();
  const guild = {
    available: true,
    members: { fetch: async () => ({ roles: { cache: [{ id: role }] } }) },
  };
  const api = start({
    Options,
    ApplicationCommandOptionType: { String: 3 },
    GatewayIntentBits: { Guilds: 1 },
    MessageFlags: { Ephemeral: 64 },
    Client: class {
      constructor() {
        return Object.assign(client, {
          rest: new EventEmitter(),
          guilds: { cache: new Map([[guildId, guild]]) },
          isReady: () => true,
          application: { commands: { create: async () => {} } },
          login,
          destroy: async () => {},
        });
      }
    },
  });
  return { api, events, client, guildId, user, accountId, login };
}
test("a capacity mismatch stops startup before registering exports", (t) => {
  const { start, globals, events } = host(t);
  mkdirSync("data/r-queue", { recursive: true });
  writeFileSync("data/r-queue/config.json", JSON.stringify({ capacity: 3 }));
  const output = t.mock.method(console, "error", () => {});
  start();
  events.emit("consoleCommand", "rqueue", ["doctor"]);
  assert.match(
    String(output.mock.calls.at(-1)?.arguments[0]),
    /capacity must match/,
  );
  const reject = t.mock.fn();
  events.emit("playerConnecting", { reject });
  assert.equal(reject.mock.callCount(), 1);
  assert.equal(globals.Exports.register.mock.callCount(), 0);
});
test("a second timed console grant starts at the corrected clock", (t) => {
  const { events, start, advance } = host(t);
  const api = start();
  const id = "ab".repeat(16);
  events.emit("consoleCommand", "rqueue", ["grant", id, "30", "60"]);
  advance();
  events.emit("consoleCommand", "rqueue", ["grant", id, "50", "60"]);
  assert.equal(api.rank(id).priority, 50);
});
test("manual grants and queue controls are reserved for the console", (t) => {
  const { events, start } = host(t);
  const api = start();
  const id = "ab".repeat(16);
  const command = (...args: string[]) =>
    events.emit("consoleCommand", "rqueue", args);
  assert.throws(
    () =>
      api.apply({
        id,
        accountId: id,
        source: "manual",
        active: true,
        priority: 90,
        revision: 1,
        expiresAt: null,
      }),
    /Reserved grant source/,
  );
  command("pause");
  assert.ok(api.status().paused);
  command("resume");
  assert.equal(api.status().paused, false);
  const invalid = t.mock.method(console, "error", () => {});
  command("grant", id, "101");
  command("grant", id, "90", "0");
  command("grant", id, "90", "1.5");
  command("grant", "bad-id", "90");
  command("grant", id, "50", "10", "extra");
  command("pause", "extra");
  command("revoke", id, "extra");
  assert.equal(api.status().paused, false);
  assert.equal(invalid.mock.callCount(), 7);
  assert.equal(api.rank(id).priority, 0);
  command("grant", id, "90");
  assert.equal(api.rank(id).priority, 90);
  const output = t.mock.method(console, "log", () => {});
  command("why", id);
  assert.deepEqual(
    JSON.parse(String(output.mock.calls[0].arguments[0])),
    api.rank(id),
  );
  events.emit("playerConnecting", {
    accountId: id,
    isPending: () => true,
    update: () => {},
    reject: () => {},
  });
  command("list");
  assert.deepEqual(JSON.parse(String(output.mock.calls[1].arguments[0])), [
    { id, unverifiedNickname: "", lane: "priority", rank: 90, waitSeconds: 0 },
  ]);
  command("revoke", id);
  assert.equal(api.rank(id).priority, 0);
});
for (const rules of [
  { requireMember: true },
  { allowedRoles: ["100000000000000003"] },
])
  test(
    "membership checks cannot occupy priority overflow with " +
      Object.keys(rules)[0],
    (t) => {
      const ids = ["aa", "bb", "cc"].map((s) => s.repeat(16));
      const links = Object.fromEntries(
        ids.map((id, i) => [id, "10000000000000000" + (i + 2)]),
      );
      const { events, api } = discordHost(
        t,
        {
          maxWaiting: 1,
          overflow: 1,
          startPaused: true,
          discord: { guildId: "100000000000000001", ...rules },
        },
        links,
      );
      api.apply({
        id: "order",
        source: "store",
        accountId: ids[2],
        priority: 90,
        active: true,
        revision: 1,
        expiresAt: null,
      });
      const rejected: string[] = [];
      for (const accountId of ids)
        events.emit("playerConnecting", {
          accountId,
          isPending: () => true,
          update: () => {},
          reject: () => rejected.push(accountId),
        });
      assert.deepEqual([...rejected], [ids[1]]);
      assert.equal(api.status().waiting, 2);
      const log = t.mock.method(console, "log", () => {});
      events.emit("consoleCommand", "rqueue", ["list"]);
      assert.deepEqual(
        JSON.parse(String(log.mock.calls[0].arguments[0])).map(
          (row: { lane: string }) => row.lane,
        ),
        ["checking", "checking"],
      );
    },
  );
test("Discord linking, paid priority and revocation work through the resource exports", async (t) => {
  const { api, events, client, guildId, user, accountId } = discordHost(t);
  client.emit("clientReady", client);
  await Promise.resolve();
  const sendChat = t.mock.fn();
  events.emit("chatCommand", { accountId, sendChat }, "", "/rqueue");
  const code = String(sendChat.mock.calls[0].arguments[0]).match(
    /\/link (\w+)/,
  )?.[1];
  assert.ok(code);
  client.emit("interactionCreate", {
    isChatInputCommand: () => true,
    commandName: "link",
    guildId,
    user: { id: user },
    options: { getString: () => code },
    reply: async () => {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(api.rank(accountId).priority, 30);
  const grant = {
    source: "store",
    id: "order",
    discordId: user,
    active: true,
    priority: 80,
    revision: 1,
    expiresAt: null,
  };
  assert.equal(api.apply(grant), "applied");
  assert.equal(api.rank(accountId).priority, 80);
  events.emit("playerConnecting", {
    accountId,
    isPending: () => true,
    update: () => {},
    reject: assert.fail,
  });
  t.mock.timers.tick(500);
  assert.equal(api.status().admitting, 1);
  events.emit("playerConnected", { accountId });
  assert.equal(api.apply({ ...grant, active: false, revision: 2 }), "applied");
  assert.equal(api.rank(accountId).priority, 30);
  assert.equal(api.status().online, 1);
  events.emit("consoleCommand", "rqueue", ["unlink", accountId]);
  assert.equal(api.rank(accountId).priority, 0);
  assert.equal(api.status().online, 1);
});
test("a refund before the last seat opens removes priority even after a late renewal replay", (t) => {
  const { events, start } = host(t);
  const api = start();
  const occupied = "a1".repeat(16);
  events.emit("playerConnected", { accountId: occupied });
  const ids = Array.from({ length: 100 }, (_, i) =>
    (i + 1).toString(16).padStart(32, "0"),
  );
  const buyer = ids[99];
  const order = {
    id: "subscription",
    source: "store",
    accountId: buyer,
    priority: 80,
    active: true,
    revision: 1,
    expiresAt: Date.now() + 60000,
  };
  const renewal = { ...order, revision: 2, expiresAt: Date.now() + 120000 };
  assert.equal(api.apply(order), "applied");
  assert.equal(api.apply(renewal), "applied");
  const notices = new Set<string>();
  for (const accountId of ids)
    events.emit("playerConnecting", {
      accountId,
      isPending: () => true,
      update: () => notices.add(accountId),
      reject: () => {},
    });
  assert.equal(api.status().waiting, 100);
  assert.equal(api.status().peakWaiting, 100);
  assert.equal(
    api.apply({ ...renewal, active: false, revision: 3 }),
    "applied",
  );
  assert.equal(api.apply(renewal), "stale");
  assert.equal(api.rank(buyer).priority, 0);
  t.mock.timers.tick(500);
  assert.equal(api.status().admitting, 1);
  assert.equal(api.status().waiting, 99);
  assert.equal(notices.has(ids[0]), false);
  assert.ok(notices.has(buyer));
  events.emit("playerConnected", { accountId: ids[0] });
  t.mock.timers.tick(500);
  assert.equal(api.status().online, 2);
  assert.equal(api.status().admitted, 2);
  assert.equal(api.status().admitting, 0);
});
for (const [name, config, records] of [
  ["malformed config", "{", "{}"],
  ["unknown option", '{"unknown":true}', ""],
  ["unedited Discord ID", '{"discord":{"guildId":"REPLACE_GUILD_ID"}}', ""],
  ["bad access data", "{}", "{"],
  ["missing config", "", "{}"],
]) {
  test(name + " keeps joins closed and diagnostics available", (t) => {
    const { events, start } = host(t);
    mkdirSync("data/r-queue", { recursive: true });
    if (config) writeFileSync("data/r-queue/config.json", config);
    if (records) writeFileSync("data/r-queue/access.json", records);
    const output = t.mock.method(console, "error", () => {});
    start();
    events.emit("consoleCommand", "rqueue", ["resume"]);
    events.emit("consoleCommand", "rqueue", ["doctor"]);
    assert.match(
      String(output.mock.calls.at(-1)?.arguments[0]),
      /CLOSED.*json/,
    );
    const reject = t.mock.fn();
    events.emit("playerConnecting", { reject });
    assert.equal(reject.mock.callCount(), 1);
  });
}
test("doctor reports host limits and pending edits without revealing credentials", (t) => {
  const { events, start } = host(t);
  writeFileSync(
    "server.json",
    JSON.stringify({ maxplayers: 2, "pending-connections": 5 }),
  );
  start();
  writeFileSync("data/r-queue/config.json", '{"queueName":"pending edit"}');
  const log = t.mock.method(console, "log", () => {});
  events.emit("consoleCommand", "rqueue", ["doctor"]);
  const result = String(log.mock.calls[0].arguments[1]);
  assert.match(result, /at least 260/);
  assert.match(result, /changed on disk/);
  assert.match(result, /access public/);
});
test("doctor reads cached Discord status and reports missing roles", async (t) => {
  const { events, client } = discordHost(t);
  client.emit("clientReady", client);
  await Promise.resolve();
  const log = t.mock.method(console, "log", () => {});
  events.emit("consoleCommand", "rqueue", ["doctor"]);
  const result = String(log.mock.calls[0].arguments[1]);
  assert.match(result, /Discord guild and .link ready/);
  assert.match(result, /Check Discord role IDs/);
  assert.doesNotMatch(result, /stub/);
});
test("activity records changes once without payment identifiers", (t) => {
  const { start } = host(t);
  const api = start();
  const log = t.mock.method(console, "log", () => {});
  const grant = {
    id: "privateorder",
    accountId: "ab".repeat(16),
    priority: 60,
    source: "shop",
    revision: 1,
    active: true,
    expiresAt: null,
  };
  api.apply(grant);
  api.apply(grant);
  api.apply({ ...grant, revision: 2, active: false });
  api.apply(grant);
  assert.equal(log.mock.callCount(), 2);
  const lines = log.mock.calls.map((c) => String(c.arguments[1]));
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).event),
    ["grant", "revoke"],
  );
  assert.doesNotMatch(lines.join(""), /privateorder|abababab/);
});

const records = "data/r-queue/access.json";
const sale = {
  source: "store",
  id: "pass",
  accountId: "ab".repeat(16),
  priority: 50,
  active: true,
  revision: 1,
  expiresAt: null,
};
test("lost refund history blocks writes and startup until restored", (t) => {
  const { events, start, globals } = host(t);
  const api = start();
  api.apply(sale);
  api.apply({ ...sale, active: false, revision: 2 });
  const saved = readFileSync(records);
  rmSync(records);
  const log = t.mock.method(console, "log", () => {});
  events.emit("consoleCommand", "rqueue", ["doctor"]);
  assert.match(
    String(log.mock.calls[0].arguments[1]),
    /FAIL Missing access.json/,
  );
  assert.throws(() => api.apply({ ...sale, revision: 3 }), /Missing access/);
  events.emit("resourceStop", "r-queue");
  events.removeAllListeners();
  globals.Exports.register.mock.resetCalls();
  start();
  assert.equal(globals.Exports.register.mock.callCount(), 0);
  assert.equal(existsSync(records), false);
  const reject = t.mock.fn();
  events.emit("playerConnecting", { reject });
  assert.equal(reject.mock.callCount(), 1);
  events.removeAllListeners();
  writeFileSync(records, saved);
  const restored = start();
  assert.equal(restored.apply(sale), "stale");
  assert.equal(restored.rank(sale.accountId).priority, 0);
});
test("duplicate grant keys fail doctor and prevent startup", (t) => {
  const { events, start, globals } = host(t);
  start();
  writeFileSync(
    records,
    JSON.stringify({
      links: {},
      grants: [sale, { ...sale, revision: 2, active: false }],
    }),
  );
  const log = t.mock.method(console, "log", () => {});
  events.emit("consoleCommand", "rqueue", ["doctor"]);
  assert.match(
    String(log.mock.calls[0].arguments[1]),
    /FAIL .*duplicate grants/,
  );
  events.emit("resourceStop", "r-queue");
  events.removeAllListeners();
  globals.Exports.register.mock.resetCalls();
  start();
  assert.equal(globals.Exports.register.mock.callCount(), 0);
});
test("manual commands report no change without creating revocations", (t) => {
  const { events, start } = host(t);
  const api = start();
  const id = sale.accountId;
  const command = (...args: string[]) =>
    events.emit("consoleCommand", "rqueue", args);
  command("grant", id, "50");
  const log = t.mock.method(console, "log", () => {});
  function unchanged(verb: string, target: string, message: string) {
    const before = readFileSync(records);
    log.mock.resetCalls();
    command(verb, target);
    assert.equal(log.mock.callCount(), 1);
    assert.equal(log.mock.calls[0].arguments[0], message);
    assert.deepEqual(readFileSync(records), before);
  }
  unchanged("revoke", "cd".repeat(16), "No active manual grant");
  assert.equal(api.rank(id).priority, 50);
  command("revoke", id);
  unchanged("revoke", id, "No active manual grant");
  unchanged("unlink", id, "No Discord link");
});
for (const [input, expected] of [
  [{ maxwaiting: 5 }, "maxwaiting"],
  [
    { queueName: "x".repeat(65) },
    "queueName. Use a single line of up to 64 bytes.",
  ],
  [{ reserved: 2 }, "Reserve must leave an ordinary slot"],
  [
    { discord: { guildId: "100000000000000001", requireMembers: true } },
    "discord.requireMembers",
  ],
] as const)
  test("startup explains " + expected, (t) => {
    const { start } = host(t);
    mkdirSync("data/r-queue", { recursive: true });
    writeFileSync("data/r-queue/config.json", JSON.stringify(input));
    const error = t.mock.method(console, "error", () => {});
    start();
    assert.ok(String(error.mock.calls[0].arguments[0]).includes(expected));
  });

for (const [name, env, expected] of [
  ["file only", undefined, "file-secret"],
  ["blank environment", "  ", "file-secret"],
  ["environment override", "env-secret", "env-secret"],
] as const)
  test("Discord credentials use " + name, (t) => {
    const before = process.env.R_QUEUE_TEST_OTHER;
    const log = t.mock.method(console, "log", () => {});
    const { login, events } = discordHost(
      t,
      {},
      {},
      {
        env,
        file: '\uFEFFR_QUEUE_DISCORD_TOKEN="file-secret" # private\r\nR_QUEUE_TEST_OTHER=ignored\r\n',
      },
    );
    assert.equal(login.mock.calls[0].arguments[0], expected);
    assert.equal(process.env.R_QUEUE_TEST_OTHER, before);
    assert.equal(process.env.R_QUEUE_DISCORD_TOKEN, env);
    rmSync(".env");
    events.emit("consoleCommand", "rqueue", ["doctor"]);
    const output = log.mock.calls.map((c) => c.arguments.join(" ")).join("\n");
    assert.doesNotMatch(
      output,
      /file-secret|env-secret|FAIL Set R_QUEUE_DISCORD_TOKEN/,
    );
  });
test("missing Discord credentials skip login and explain both options", (t) => {
  const { login, events } = discordHost(t, {}, {}, {});
  assert.equal(login.mock.callCount(), 0);
  const log = t.mock.method(console, "log", () => {});
  events.emit("consoleCommand", "rqueue", ["doctor"]);
  assert.match(
    String(log.mock.calls[0].arguments[1]),
    /FAIL Set R_QUEUE_DISCORD_TOKEN .*\.env/,
  );
});
test("public servers ignore an unreadable .env", (t) => {
  const { start } = host(t);
  mkdirSync(".env");
  assert.ok(start());
});

test("a blank token in .env skips Discord login", (t) => {
  const { login } = discordHost(
    t,
    {},
    {},
    { file: "R_QUEUE_DISCORD_TOKEN=   " },
  );
  assert.equal(login.mock.callCount(), 0);
});

test("an unreadable .env closes Discord admissions without a server token", (t) => {
  const { start, events, globals } = host(t);
  const token = process.env.R_QUEUE_DISCORD_TOKEN;
  delete process.env.R_QUEUE_DISCORD_TOKEN;
  t.after(() => {
    if (token !== undefined) process.env.R_QUEUE_DISCORD_TOKEN = token;
  });
  mkdirSync(".env");
  mkdirSync("data/r-queue", { recursive: true });
  writeFileSync(
    "data/r-queue/config.json",
    JSON.stringify({
      discord: { guildId: "100000000000000001", requireMember: true },
    }),
  );
  const error = t.mock.method(console, "error", () => {});
  start();
  assert.match(
    String(error.mock.calls[0].arguments[0]),
    /CLOSED.*Cannot read \.env/,
  );
  assert.equal(globals.Exports.register.mock.callCount(), 0);
  const reject = t.mock.fn();
  events.emit("playerConnecting", { reject });
  assert.equal(reject.mock.callCount(), 1);
});

function managed(t: import("node:test").TestContext) {
  const server = host(t);
  const api = server.start();
  const control = server.globals.Exports.register.mock.calls[1]
    .arguments[1] as import("../src/control").Control;
  return { ...server, api, control };
}
test("a menu pause expires in the core even without the add-on", (t) => {
  const { control, advance, events } = managed(t);
  const revision = control.status().revision;
  for (const minutes of [0, -1, 61, 1.5])
    assert.throws(() => control.change({ action: "pause", minutes }, revision));
  control.change({ action: "pause", minutes: 1 }, revision);
  assert.equal(control.status().remaining, 60);
  events.emit("resourceStop", "r-queue-foundations");
  for (let i = 0; i < 20; i++) advance();
  t.mock.timers.tick(500);
  assert.equal(control.status().paused, false);
  assert.throws(() =>
    control.change({ action: "pause", minutes: 1 }, revision),
  );
  control.change({ action: "pause", minutes: 1 }, control.status().revision);
  events.emit("consoleCommand", "rqueue", ["pause"]);
  assert.equal(control.status().remaining, null);
  assert.equal(control.status().paused, true);
});
test("manual grants share console state, keep store priority and reject stale edits", (t) => {
  const { control, api, events } = managed(t);
  const id = sale.accountId;
  const grant = { action: "grant", id, priority: 70, minutes: null } as const;
  const initial = control.inspect(id);
  for (const priority of [0, 101, NaN])
    assert.throws(() =>
      control.change({ ...grant, priority }, initial.revision),
    );
  control.change(grant, initial.revision);
  api.apply(sale);
  assert.equal(api.rank(id).priority, 70);
  const stale = control.inspect(id);
  events.emit("consoleCommand", "rqueue", ["grant", id, "80"]);
  assert.throws(() => control.change({ action: "revoke", id }, stale.revision));
  control.change({ action: "revoke", id }, control.inspect(id).revision);
  assert.equal(api.rank(id).priority, 50);
  assert.equal(control.inspect(id).manual?.active, false);
  assert.equal(control.settings().discord, false);
  events.emit("resourceStop", "r-queue");
  assert.throws(() => api.apply(sale));
  assert.throws(() => control.list());
  assert.throws(() => control.change(grant, initial.revision));
});
test("waiting list reports positions per lane instead of arrival index", (t) => {
  const { control, events, api } = managed(t);
  const ids = ["01".repeat(16), sale.accountId, "02".repeat(16)];
  api.apply(sale);
  for (const accountId of ids)
    events.emit("playerConnecting", {
      accountId,
      isPending: () => true,
      update: () => {},
      reject: () => {},
    });
  assert.deepEqual(
    control.list().map((r) => [r.lane, r.position]),
    [
      ["standard", 1],
      ["priority", 1],
      ["standard", 2],
    ],
  );
});
