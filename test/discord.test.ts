import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Response } from "undici";
import { REST, Options, Client, type ClientOptions } from "discord.js";
import { EventEmitter } from "node:events";
import { Queue } from "../src/queue";
import { settings } from "../src/config";
import { Access } from "../src/access";
import { discord } from "../src/discord";

test("a failed link save gets one private reply even if Discord rejects delivery", async (t) => {
  const { current, access } = fixture(t, async () => {});
  const account = "af".repeat(16);
  const code = access.code(account);
  const reply = t.mock.fn(
    async (_message: { flags: number; content: string }) => {
      throw Error("offline");
    },
  );
  const redeem = t.mock.method(access, "redeem", () => {
    throw Error("disk full");
  });
  const action = {
    guildId: "100000000000000001",
    isChatInputCommand: () => true,
    commandName: "link",
    user: { id: "100000000000000002" },
    options: { getString: () => code },
    reply,
  };
  current.emit("interactionCreate", action);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reply.mock.callCount(), 1);
  assert.deepEqual(reply.mock.calls[0].arguments[0], {
    flags: 64,
    content: "Link failed. Please try again.",
  });
  assert.equal(access.linked(account), undefined);
  current.emit("interactionCreate", { ...action, replied: true });
  assert.equal(reply.mock.callCount(), 1);
  redeem.mock.restore();
  assert.equal(access.redeem(code, action.user.id), true);
});
test("a late unknown member response cannot change access after shutdown", async (t) => {
  const { bot, guild, access } = fixture(t, async () => {});
  guild.members.fetch = async () => {
    throw Object.assign(Error("Unknown member"), { code: 10007 });
  };
  const user = "100000000000000002";
  const work = bot.refresh(user);
  bot.stop();
  await work;
  assert.equal(access.cached(user), false);
});

function fixture(
  t: import("node:test").TestContext,
  login: () => Promise<void>,
  roles: Record<string, number> = { "100000000000000003": 90 },
  elapsed = Date.now,
) {
  const dir = mkdtempSync(join(tmpdir(), "rqueue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const access = new Access(join(dir, "access.json"), elapsed);
  const seen = new Set<string>();
  const guildId = "100000000000000001";
  const guild = {
    available: true,
    members: {
      fetch: async ({ user }: { user: string }) => {
        seen.add(user);
        return { roles: { cache: [] as { id: string }[] } };
      },
    },
  };
  let current!: EventEmitter;
  let options!: ClientOptions;
  let rest!: REST;
  const transport = { makeRequest: async () => new Response("{}") };
  const sdk = {
    Options,
    REST,
    DefaultRestOptions: transport,
    ApplicationCommandOptionType: { String: 3 },
    MessageFlags: { Ephemeral: 64 },
    Client: class extends EventEmitter {
      constructor(config: ClientOptions) {
        super();
        options = config;
        rest = new REST({ ...config.rest, offset: 0 }).setToken("stub");
        Object.assign(this, { rest });
        current = this;
      }
      guilds = { cache: new Map([[guildId, guild]]) };
      login = login;
      isReady() {
        return true;
      }
      async destroy() {}
    },
    GatewayIntentBits: { Guilds: 1 },
  };
  const bot = discord(
    { guildId, roles, requireLink: true },
    access,
    "stub",
    sdk as unknown as typeof import("discord.js"),
  );
  t.after(() => bot.stop());
  return { bot, seen, rest, current, guild, access, options, transport };
}
test("verification before the first scan excludes healthy waiting", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 101 });
  const { bot } = fixture(t, async () => {});
  await Promise.resolve();
  void bot.refresh("busy");
  assert.equal(bot.lookup("waiting").waited, 0);
  t.mock.timers.tick(399);
  bot.scan(["waiting"]);
  assert.equal(bot.lookup("waiting").waited, 399);
});
for (const everyone of [false, true])
  test(
    "link-only servers skip member lookups " +
      (everyone ? "with only @everyone" : "without roles"),
    async (t) => {
      const { bot, seen } = fixture(
        t,
        async () => {},
        everyone ? { "100000000000000001": 90 } : {},
      );
      assert.equal(bot.scan(["linked"]), false);
      assert.equal(bot.checking("linked"), false);
      await bot.refresh("linked");
      assert.equal(seen.size, 0);
    },
  );
test("the Discord SDK retries a limited member request without forgiving downtime", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { bot, options, guild, transport } = fixture(t, async () => {});
  let release!: () => void;
  const busy = new Promise<void>((resolve) => {
    release = resolve;
  });
  guild.members.fetch = async () => {
    await busy;
    return { roles: { cache: [] } };
  };
  t.after(() => release());
  let attempts = 0;
  transport.makeRequest = async () => {
    attempts++;
    if (attempts === 1)
      return new Response("{}", {
        status: 429,
        headers: {
          "retry-after": "0.05",
          "content-type": "application/json",
        },
      });
    t.mock.timers.tick(80);
    return new Response("{}", {
      headers: { "content-type": "application/json" },
    });
  };
  const api = new REST({ ...options.rest, offset: 0 }).setToken("stub");
  bot.scan(["busy", "waiting"]);
  await api.get("/guilds/100000000000000001/members/100000000000000002");
  assert.equal(attempts, 2);
  assert.equal(bot.lookup("waiting").waited, 30);
});
test("preemptive bucket pacing keeps overflow eligible and backlog time free", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { bot, options, transport, guild } = fixture(t, async () => {});
  let release!: () => void;
  const busy = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  guild.members.fetch = async () => {
    await busy;
    return { roles: { cache: [] } };
  };
  bot.scan(["busy", "waiting"]);
  let calls = 0;
  transport.makeRequest = async () =>
    new Response("{}", {
      headers: {
        "content-type": "application/json",
        "x-ratelimit-limit": "1",
        "x-ratelimit-remaining": String(calls++),
        "x-ratelimit-reset-after": "0.05",
      },
    });
  const api = new REST({ ...options.rest, offset: 0 }).setToken("stub");
  const path = "/guilds/100000000000000001/members/100000000000000002";
  let paced = false;
  let checking = false;
  api.on("rateLimited", () => {
    paced = true;
    queueMicrotask(() => {
      checking = bot.checking("waiting");
      t.mock.timers.tick(50);
    });
  });
  await api.get(path);
  await api.get(path);
  assert.ok(paced);
  assert.ok(checking);
  assert.equal(bot.lookup("waiting").waited, 50);
  assert.equal(bot.checking("waiting"), true);
});
test("a backward clock step replaces stale Discord buckets and discards late results", async (t) => {
  let wall = 7200000;
  t.mock.method(Date, "now", () => wall);
  const { bot, access, current, rest, guild, transport } = fixture(
    t,
    async () => {},
  );
  let elapsed = 1000;
  t.mock.method(access, "now", () => elapsed);
  const path = "/guilds/100000000000000001/members/100000000000000002";
  transport.makeRequest = async () =>
    new Response("{}", {
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset-after": "1",
      },
    });
  await rest.get(path);
  const user = "100000000000000002";
  let release!: () => void;
  const busy = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = current as EventEmitter & { rest: REST };
  guild.members.fetch = async () => {
    if (client.rest === rest) {
      await busy;
      return { roles: { cache: [{ id: "100000000000000003" }] } };
    }
    await client.rest.get(path);
    return { roles: { cache: [] } };
  };
  bot.scan([user]);
  const old = bot.refresh(user);
  wall -= 3600000;
  elapsed += 500;
  bot.scan([user]);
  assert.ok(client.rest !== rest);
  await assert.rejects(
    () => rest.get("/guilds/100000000000000005/members/100000000000000006"),
    /request retired/,
  );
  await bot.refresh(user);
  assert.ok(access.cached(user));
  release();
  await old;
  const id = "a".repeat(32);
  access.redeem(access.code(id), user);
  assert.equal(access.rank(id).priority, 0);
});
for (const phase of ["login", "reconnect"])
  test(
    "a rollback during " + phase + " resets the request scheduler on recovery",
    async (t) => {
      let wall = 7200000;
      t.mock.method(Date, "now", () => wall);
      let elapsed = 1000;
      const { bot, current, rest } = fixture(
        t,
        async () => {},
        undefined,
        () => elapsed,
      );
      let ready = phase === "reconnect";
      const client = Object.assign(current, {
        rest,
        token: "normalized",
        isReady: () => ready,
      });
      await rest.get("/gateway/bot");
      bot.scan([]);
      ready = false;
      elapsed += 300;
      wall -= 3600000;
      bot.scan([]);
      assert.ok(client.rest === rest);
      elapsed += 900;
      ready = true;
      bot.scan([]);
      assert.ok(client.rest !== rest);
      const replacement = client.rest;
      const setToken = t.mock.method(REST.prototype, "setToken");
      wall -= 3600000;
      bot.scan([]);
      assert.equal(setToken.mock.calls[0].arguments[0], "normalized");
      assert.ok(client.rest !== replacement);
      const latest = client.rest;
      bot.scan([]);
      assert.ok(client.rest === latest);
    },
  );
test("a gateway 429 retries login after a clock rollback without waiting for wall time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let elapsed = 0,
    wall = 7200000,
    calls = 0;
  t.mock.method(Date, "now", () => wall);
  const { bot, transport } = fixture(
    t,
    async function (this: EventEmitter & { rest: REST }) {
      let ready = false;
      Object.assign(this, {
        isReady: () => ready,
        application: { commands: { create: async () => {} } },
      });
      await this.rest.get("/gateway/bot");
      ready = true;
      this.emit("clientReady", this);
    },
    undefined,
    () => elapsed,
  );
  transport.makeRequest = async () =>
    ++calls === 1
      ? new Response("{}", {
          status: 429,
          headers: {
            "x-ratelimit-global": "true",
            "retry-after": "7",
            "content-type": "application/json",
          },
        })
      : new Response("{}", { headers: { "content-type": "application/json" } });
  const advance = async (ms: number) => {
    elapsed += ms;
    wall += ms;
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
    bot.scan([]);
  };
  await advance(0);
  assert.equal(calls, 1);
  wall -= 3600000;
  await advance(5000);
  assert.equal(calls, 1);
  await advance(2000);
  assert.equal(calls, 2);
  assert.ok(bot.ready());
});
for (const scope of [
  "global",
  "route",
  "overlapping",
  "retired global",
  "retired route",
])
  test(
    "/link registration respects " + scope + " rate limits after rollback",
    async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      let elapsed = 0,
        wall = 7200000,
        calls = 0;
      t.mock.method(Date, "now", () => wall);
      const { bot, current, transport } = fixture(
        t,
        async () => {},
        undefined,
        () => elapsed,
      );
      const client = current as EventEmitter & { rest: REST };
      const path =
        "/applications/100000000000000004/guilds/100000000000000001/commands";
      Object.assign(client, {
        application: { commands: { create: () => client.rest.post(path) } },
      });
      transport.makeRequest = async () => {
        if (!calls && scope.startsWith("retired")) {
          wall -= 3600000;
          bot.scan([]);
        }
        return ++calls === 1
          ? new Response("{}", {
              status: 429,
              headers: {
                "retry-after": "7",
                "content-type": "application/json",
                ...(scope.endsWith("global")
                  ? { "x-ratelimit-global": "true" }
                  : {}),
              },
            })
          : new Response("{}", {
              headers: { "content-type": "application/json" },
            });
      };
      const advance = async (ms: number) => {
        elapsed += ms;
        wall += ms;
        t.mock.timers.tick(ms);
        await new Promise((resolve) => setImmediate(resolve));
        bot.scan([]);
      };
      client.emit("clientReady", client);
      await advance(0);
      assert.equal(calls, 1);
      if (scope === "overlapping") {
        await advance(3000);
        const send = transport.makeRequest;
        transport.makeRequest = async () =>
          new Response("{}", {
            status: 429,
            headers: { "x-ratelimit-global": "true", "retry-after": "30" },
          });
        await client.rest.options.makeRequest(
          "https://discord.com/api/v10/guilds/100000000000000001/members/100000000000000002",
          {},
        );
        transport.makeRequest = send;
      }
      wall -= 3600000;
      await advance(500);
      await advance(scope === "overlapping" ? 3499 : 6499);
      assert.equal(calls, 1);
      assert.equal(bot.ready(), false);
      await advance(1);
      if (scope === "overlapping") {
        await advance(25999);
        assert.equal(calls, 1);
        assert.equal(bot.ready(), false);
        await advance(1);
      }
      assert.equal(calls, 2);
      assert.ok(bot.ready());
    },
  );
test("global 429s count as unavailable even on unrelated routes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { bot, options, transport } = fixture(t, async () => {});
  transport.makeRequest = async () =>
    new Response("{}", {
      status: 429,
      headers: { "x-ratelimit-global": "true", "retry-after": "60" },
    });
  bot.scan(["busy", "waiting"]);
  t.mock.timers.tick(200);
  await options.rest!.makeRequest!(
    "https://discord.com/api/v10/applications/123/commands",
    {},
  );
  t.mock.timers.tick(40000);
  assert.equal(bot.lookup("waiting").waited, 200);
  assert.equal(bot.backlogged("waiting"), false);
  assert.ok(bot.checking("waiting"));
  t.mock.timers.tick(20500);
  assert.equal(bot.lookup("waiting").waited, 700);
});
test("a 250-member burst drains between scans with one guild request in flight", async (t) => {
  const { bot, guild, access } = fixture(t, async () => {});
  const ids = Array.from({ length: 250 }, (_, i) =>
    String(100000000000000000n + BigInt(i)),
  );
  let active = 0,
    peak = 0;
  guild.members.fetch = async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { roles: { cache: [] } };
  };
  bot.scan(ids);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 1);
  assert.ok(ids.every((id) => access.cached(id)));
});
test("provisional overflow keeps its original deadline during Discord retries", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  for (const outcome of ["priority", "standard", "outage"]) {
    const { bot, guild, access } = fixture(t, async () => {});
    const user = "100000000000000002",
      regular = "a".repeat(32),
      payer = "b".repeat(32);
    access.redeem(access.code(payer), user);
    let attempts = 0;
    guild.members.fetch = async () => {
      if (++attempts === 1 || outcome === "outage") throw Error("temporary");
      return {
        roles: {
          cache: outcome === "priority" ? [{ id: "100000000000000003" }] : [],
        },
      };
    };
    const queue = new Queue(
      settings.parse({
        capacity: 1,
        maxWaiting: 1,
        overflow: 1,
        startPaused: true,
      }),
      (key, before) => access.rank(key, before),
      undefined,
      (key) => key === payer && bot.checking(user),
    );
    const errors: string[] = [];
    for (const accountId of [regular, payer])
      queue.join({
        accountId,
        isPending: () => true,
        update: () => {},
        reject: (m) => errors.push(m ?? ""),
      });
    for (let ms = 0; ms <= 10000; ms += 500) {
      bot.scan([user], [], new Set([user]));
      await new Promise((resolve) => setImmediate(resolve));
      queue.tick(Date.now());
      if (ms === 500) assert.equal(bot.backlogged(user), false);
      if (ms < 3000 || (outcome === "outage" && ms < 10000))
        assert.deepEqual(errors, []);
      if (ms === 3000)
        assert.equal(errors.length, outcome === "standard" ? 1 : 0);
      t.mock.timers.tick(500);
    }
    assert.equal(errors.length, outcome === "priority" ? 0 : 1);
    if (outcome === "priority") assert.equal(access.rank(payer).priority, 90);
  }
});
test("provisional overflow gets a lookup during the first wave of a full queue", async (t) => {
  const { bot, seen } = fixture(t, async () => {});
  const ids = Array.from({ length: 250 }, (_, i) => String(i));
  bot.scan([...ids, "payer"], [], new Set(["payer"]));
  assert.equal(seen.size, 1);
  assert.ok(seen.has("payer"));
  bot.scan([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.size, 1);
});
test("eight provisional checks finish during a slow burst without starving regular checks", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { bot, guild, access } = fixture(t, async () => {});
  const regular = Array.from({ length: 250 }, (_, i) => String(i));
  const overflow = new Set(
    Array.from({ length: 8 }, (_, i) => String(i + 250)),
  );
  guild.members.fetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    return { roles: { cache: [] } };
  };
  for (let i = 0; i < 99; i++) {
    if (i % 5 === 0) bot.scan([...regular, ...overflow], [], overflow);
    t.mock.timers.tick(100);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok([...overflow].every((id) => access.cached(id)));
  assert.ok(regular.slice(0, 4).every((id) => access.cached(id)));
});
for (const [duration, split] of [
  [1000, false],
  [14800, false],
  [14999, false],
  [15000, false],
  [15001, false],
  [17000, false],
  [14800, true],
  [14999, true],
  [15000, true],
  [15001, true],
] as const)
  test(
    (split ? "split guild outages" : "a guild outage") +
      " while backlogged count only downtime of " +
      duration +
      " ms",
    async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: 1000 });
      const { bot, current, guild, access } = fixture(t, async () => {});
      const id = "e".repeat(32),
        user = "100000000000000002",
        guildId = "100000000000000001";
      access.redeem(access.code(id), user);
      const config = settings.parse({
        capacity: 1,
        discord: { guildId, requireMember: true },
      });
      let release!: () => void;
      const busy = new Promise<void>((resolve) => {
        release = resolve;
      });
      guild.members.fetch = async ({ user: requested }) => {
        if (requested !== user) await busy;
        return { roles: { cache: [] } };
      };
      const queue = new Queue(
        config,
        (key) => access.rank(key),
        undefined,
        undefined,
        (key) => access.admission(key, config.discord),
        () => bot.backlogged(user),
        () => bot.lookup(user),
      );
      const errors: string[] = [];
      queue.join({
        accountId: id,
        isPending: () => true,
        update: () => {},
        reject: (m) => errors.push(m ?? ""),
      });
      bot.scan(["busy", user]);
      queue.tick(Date.now());
      t.mock.timers.tick(1);
      guild.available = false;
      current.emit("guildUnavailable", { id: guildId });
      t.mock.timers.tick(499);
      if (duration !== 17000 && duration !== 1000) queue.tick(Date.now());
      if (split) {
        t.mock.timers.tick(501);
        guild.available = true;
        current.emit("guildAvailable", { id: guildId });
        t.mock.timers.tick(400);
        guild.available = false;
        current.emit("guildUnavailable", { id: guildId });
        t.mock.timers.tick(duration - 1000);
      } else t.mock.timers.tick(duration - 499);
      guild.available = true;
      current.emit("guildAvailable", { id: guildId });
      t.mock.timers.tick(17000 - duration);
      bot.scan([user]);
      release();
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(access.cached(user));
      queue.tick(Date.now());
      assert.equal(queue.status().admitting, duration < 15000 ? 1 : 0);
      assert.equal(errors.length, duration < 15000 ? 0 : 1);
    },
  );
for (const outage of [14000, 14980, 15010, 17000])
  test(
    "a paced lookup after " +
      outage +
      " ms counts outage time toward membership verification",
    async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: 1000 });
      const { bot, guild, access, transport, rest } = fixture(
        t,
        async () => {},
      );
      let calls = 0;
      transport.makeRequest = async () =>
        new Response("{}", {
          headers: {
            "content-type": "application/json",
            "x-ratelimit-limit": "1",
            "x-ratelimit-remaining": String(calls++),
            "x-ratelimit-reset-after": "0.05",
          },
        });
      const path = "/guilds/100000000000000001/members/100000000000000002";
      rest.on("rateLimited", () =>
        queueMicrotask(() => t.mock.timers.tick(50)),
      );
      guild.members.fetch = async () => {
        await rest.get(path);
        return { roles: { cache: [] } };
      };
      const id = "c".repeat(32),
        user = "100000000000000002";
      access.redeem(access.code(id), user);
      const config = settings.parse({
        capacity: 1,
        discord: { guildId: "100000000000000001", requireMember: true },
      });
      const queue = new Queue(
        config,
        (key) => access.rank(key),
        undefined,
        undefined,
        (key) => access.admission(key, config.discord),
        () => bot.backlogged(user),
        () => bot.lookup(user),
      );
      const errors: string[] = [];
      queue.join({
        accountId: id,
        isPending: () => true,
        update: () => {},
        reject: (m) => errors.push(m ?? ""),
      });
      guild.available = false;
      bot.scan([user]);
      queue.tick(Date.now());
      t.mock.timers.tick(outage);
      await rest.get(path);
      guild.available = true;
      bot.scan([user]);
      await bot.refresh(user);
      assert.ok(access.cached(user));
      assert.equal(calls, 2);
      queue.tick(Date.now());
      assert.equal(queue.status().admitting, outage < 15000 ? 1 : 0);
      assert.equal(errors.length, outage < 15000 ? 0 : 1);
      assert.equal(bot.lookup(user).waited, 50);
    },
  );
for (const duration of [14000, 16000])
  test(
    "a delayed tick uses the backlog at the " +
      duration +
      " ms member response",
    async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: 1000 });
      const { bot, access } = fixture(t, async () => {});
      const id = "c".repeat(32),
        user = "100000000000000002";
      access.redeem(access.code(id), user);
      const config = settings.parse({
        capacity: 1,
        discord: { guildId: "100000000000000001", requireMember: true },
      });
      const queue = new Queue(
        config,
        (key) => access.rank(key),
        undefined,
        undefined,
        (key) => access.admission(key, config.discord),
        () => bot.backlogged(user),
        () => bot.lookup(user),
      );
      const reject = t.mock.fn();
      queue.join({
        accountId: id,
        isPending: () => true,
        update: () => {},
        reject,
      });
      bot.scan([user]);
      queue.tick(Date.now());
      t.mock.timers.tick(duration);
      await bot.refresh(user);
      t.mock.timers.tick(55000 - duration);
      bot.scan([user]);
      queue.tick(Date.now());
      assert.equal(queue.status().admitting, duration < 15000 ? 1 : 0);
      assert.equal(reject.mock.callCount(), duration < 15000 ? 0 : 1);
    },
  );
test("a stalled tick still charges a failed attempt started from backlog before its retry", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { bot, guild, access } = fixture(t, async () => {});
  const id = "a".repeat(32),
    user = "100000000000000002";
  access.redeem(access.code(id), user);
  const config = settings.parse({
    capacity: 1,
    discord: { guildId: "100000000000000001", requireMember: true },
  });
  let attempts = 0;
  guild.members.fetch = async ({ user: requested }) => {
    if (requested === user && ++attempts === 1) {
      await new Promise((resolve) => setTimeout(resolve, 10000));
      throw Error("timeout");
    }
    await new Promise((resolve) =>
      setTimeout(resolve, requested === user ? 2500 : 1000),
    );
    return { roles: { cache: [] } };
  };
  const queue = new Queue(
    config,
    (key) => access.rank(key),
    undefined,
    undefined,
    (key) => access.admission(key, config.discord),
    () => bot.backlogged(user),
    () => bot.lookup(user),
  );
  const errors: string[] = [];
  queue.join({
    accountId: id,
    isPending: () => true,
    update: () => {},
    reject: (m) => errors.push(m ?? ""),
  });
  const tick = () => {
    bot.scan(["other", user]);
    queue.tick(Date.now());
  };
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  tick();
  await advance(1000);
  await advance(10000);
  await advance(6000);
  tick();
  assert.equal(attempts, 2);
  assert.deepEqual(errors, []);
  await advance(2500);
  tick();
  assert.match(errors[0], /Could not verify/);
  assert.equal(queue.status().admitting, 0);
});
test("a fast second failure preserves both retry backlog intervals", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { bot, guild, access } = fixture(t, async () => {});
  const id = "d".repeat(32),
    user = "100000000000000002";
  access.redeem(access.code(id), user);
  const config = settings.parse({
    capacity: 1,
    discord: { guildId: "100000000000000001", requireMember: true },
  });
  let attempts = 0;
  guild.members.fetch = async ({ user: requested }) => {
    const attempt = requested === user ? ++attempts : 0;
    const duration =
      attempt === 0
        ? requested === "first"
          ? 3089
          : 8005
        : [0, 8901, 5, 50][attempt];
    await new Promise((resolve) => setTimeout(resolve, duration));
    if (attempt === 1 || attempt === 2) throw Error("temporary");
    return { roles: { cache: [] } };
  };
  const queue = new Queue(
    config,
    (key) => access.rank(key),
    undefined,
    undefined,
    (key) => access.admission(key, config.discord),
    () => bot.backlogged(user),
    () => bot.lookup(user),
  );
  const errors: string[] = [];
  queue.join({
    accountId: id,
    isPending: () => true,
    update: () => {},
    reject: (m) => errors.push(m ?? ""),
  });
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  bot.scan([user, "first"]);
  queue.tick(Date.now());
  await advance(8901);
  await advance(2599);
  queue.tick(Date.now());
  await advance(401);
  bot.scan([user]);
  await advance(89);
  bot.scan([user, "second"]);
  await advance(5);
  await advance(5);
  queue.tick(Date.now());
  await advance(3000);
  bot.scan([user]);
  queue.tick(Date.now());
  await advance(5000);
  await advance(50);
  queue.tick(Date.now());
  assert.equal(attempts, 3);
  assert.deepEqual(errors, []);
  assert.equal(queue.status().admitting, 1);
});
test("a delayed retry excludes healthy waiting across an outage and a reconnect signal", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { bot, current, guild, access } = fixture(t, async () => {});
  const id = "a".repeat(32),
    user = "100000000000000002",
    guildId = "100000000000000001";
  access.redeem(access.code(id), user);
  const config = settings.parse({
    capacity: 1,
    discord: { guildId, requireMember: true },
  });
  let release!: () => void;
  const busy = new Promise<void>((resolve) => {
    release = resolve;
  });
  let attempts = 0;
  guild.members.fetch = async ({ user: requested }) => {
    if (requested !== user) await busy;
    else if (++attempts === 1) throw Error("temporary");
    return { roles: { cache: [] } };
  };
  const queue = new Queue(
    config,
    (key) => access.rank(key),
    undefined,
    undefined,
    (key) => access.admission(key, config.discord),
    () => bot.backlogged(user),
    () => bot.lookup(user),
  );
  const errors: string[] = [];
  queue.join({
    accountId: id,
    isPending: () => true,
    update: () => {},
    reject: (m) => errors.push(m ?? ""),
  });
  bot.scan([user, "busy"]);
  queue.tick(Date.now());
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5000);
  current.emit("shardReconnecting", 0);
  t.mock.timers.tick(100);
  current.emit("shardResume", 0);
  t.mock.timers.tick(8900);
  guild.available = false;
  current.emit("guildUnavailable", { id: guildId });
  t.mock.timers.tick(2000);
  guild.available = true;
  current.emit("guildAvailable", { id: guildId });
  bot.scan([user]);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  queue.tick(Date.now());
  assert.equal(attempts, 2);
  assert.deepEqual(errors, []);
  assert.equal(queue.status().admitting, 1);
});
for (const [disconnect, resume] of [
  ["shardReconnecting", "shardResume"],
  ["shardDisconnect", "shardReady"],
])
  test(
    "a cached guild stays offline from " + disconnect + " until " + resume,
    async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: 1000 });
      const { bot, current, guild, access } = fixture(t, async () => {});
      const id = "c".repeat(32),
        user = "100000000000000002",
        guildId = "100000000000000001";
      access.redeem(access.code(id), user);
      Object.assign(current, {
        application: { commands: { create: async () => {} } },
      });
      current.emit("clientReady", current);
      await Promise.resolve();
      assert.ok(bot.ready());
      let release!: () => void;
      const busy = new Promise<void>((resolve) => {
        release = resolve;
      });
      guild.members.fetch = async ({ user: requested }) => {
        if (requested !== user) await busy;
        return { roles: { cache: [] } };
      };
      const config = settings.parse({
        capacity: 1,
        discord: { guildId, requireMember: true },
      });
      const queue = new Queue(
        config,
        (key) => access.rank(key),
        undefined,
        undefined,
        (key) => access.admission(key, config.discord),
        () => bot.backlogged(user),
        () => bot.lookup(user),
      );
      const errors: string[] = [];
      queue.join({
        accountId: id,
        isPending: () => true,
        update: () => {},
        reject: (m) => errors.push(m ?? ""),
      });
      bot.scan(["busy", user]);
      queue.tick(Date.now());
      if (disconnect === "shardDisconnect") current.emit(disconnect, {}, 0);
      else current.emit(disconnect, 0);
      t.mock.timers.tick(500);
      bot.scan(["busy", user]);
      queue.tick(Date.now());
      assert.equal(bot.ready(), false);
      assert.equal(bot.checking(user), false);
      t.mock.timers.tick(16500);
      current.emit(resume, 0);
      assert.ok(bot.ready());
      bot.scan([user]);
      release();
      await new Promise((resolve) => setImmediate(resolve));
      queue.tick(Date.now());
      assert.equal(queue.status().admitting, 0);
      assert.match(errors[0], /Could not verify/);
    },
  );
test("a retry cooldown ending between ticks stops charging at its exact due time", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { bot, guild, access } = fixture(t, async () => {});
  const id = "a".repeat(32),
    user = "100000000000000002";
  access.redeem(access.code(id), user);
  const config = settings.parse({
    capacity: 1,
    discord: { guildId: "100000000000000001", requireMember: true },
  });
  let attempts = 0;
  guild.members.fetch = async ({ user: requested }) => {
    if (requested === user && ++attempts === 1) {
      await new Promise((resolve) => setTimeout(resolve, 9901));
      throw Error("timeout");
    }
    await new Promise((resolve) =>
      setTimeout(resolve, requested === user ? 2050 : 10099),
    );
    return { roles: { cache: [] } };
  };
  const queue = new Queue(
    config,
    (key) => access.rank(key),
    undefined,
    undefined,
    (key) => access.admission(key, config.discord),
    () => bot.backlogged(user),
    () => bot.lookup(user),
  );
  const errors: string[] = [];
  queue.join({
    accountId: id,
    isPending: () => true,
    update: () => {},
    reject: (m) => errors.push(m ?? ""),
  });
  const tick = () => {
    bot.scan([user, "other"]);
    queue.tick(Date.now());
  };
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  tick();
  await advance(9901);
  await advance(2599);
  tick();
  await advance(500);
  tick();
  await advance(7000);
  tick();
  await advance(2050);
  await advance(450);
  tick();
  assert.deepEqual(errors, []);
  assert.equal(queue.status().admitting, 1);
});
test("a delayed tick spanning retry eligibility excludes the busy lookup slot", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { bot, guild, access } = fixture(t, async () => {});
  const user = "100000000000000002",
    id = "b".repeat(32);
  access.redeem(access.code(id), user);
  const config = settings.parse({
    capacity: 1,
    discord: { guildId: "100000000000000001", requireMember: true },
  });
  let attempts = 0;
  guild.members.fetch = async ({ user: requested }) => {
    if (requested === user && ++attempts === 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      throw Error("temporary");
    }
    if (requested !== user)
      await new Promise((resolve) => setTimeout(resolve, 17000));
    return { roles: { cache: [] } };
  };
  const queue = new Queue(
    config,
    (key) => access.rank(key),
    undefined,
    undefined,
    (key) => access.admission(key, config.discord),
    () => bot.backlogged(user),
    () => bot.lookup(user),
  );
  const errors: string[] = [];
  queue.join({
    accountId: id,
    isPending: () => true,
    update: () => {},
    reject: (m) => errors.push(m ?? ""),
  });
  const tick = () => {
    bot.scan([user, "other"]);
    queue.tick(Date.now());
  };
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  tick();
  await advance(1000);
  tick();
  await advance(16000);
  assert.equal(bot.backlogged(user), true);
  tick();
  assert.deepEqual(errors, []);
  assert.equal(queue.status().waiting, 1);
  await advance(1000);
  tick();
  assert.equal(attempts, 2);
  assert.equal(queue.status().admitting, 1);
});
test("membership counts a queued lookup starting between scheduler ticks", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { bot, guild, access } = fixture(t, async () => {});
  const user = "100000000000000002",
    id = "a".repeat(32);
  const config = settings.parse({
    capacity: 1,
    discord: { guildId: "100000000000000001", requireMember: true },
  });
  access.redeem(access.code(id), user);
  guild.members.fetch = async ({ user: requested }) => {
    await new Promise((resolve) =>
      setTimeout(resolve, requested === user ? 15099 : 1),
    );
    return { roles: { cache: [] } };
  };
  const queue = new Queue(
    config,
    (key) => access.rank(key),
    undefined,
    undefined,
    (key) => access.admission(key, config.discord),
    () => bot.backlogged(user),
    () => bot.lookup(user),
  );
  const errors: string[] = [];
  queue.join({
    accountId: id,
    isPending: () => true,
    update: () => {},
    reject: (reason) => errors.push(reason ?? ""),
  });
  bot.scan(["first", user]);
  queue.tick(Date.now());
  t.mock.timers.tick(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bot.lookup(user).waited, 1);
  t.mock.timers.tick(499);
  queue.tick(Date.now());
  t.mock.timers.tick(14600);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(access.cached(user));
  t.mock.timers.tick(400);
  queue.tick(Date.now());
  assert.match(errors[0], /Could not verify/);
  assert.equal(queue.status().admitting, 0);
});
test("a ten-second failed lookup can retry before verification expires", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { bot, guild, access } = fixture(t, async () => {});
  const id = "a".repeat(32);
  let attempts = 0;
  guild.members.fetch = async () => {
    if (++attempts === 1) {
      await new Promise((resolve) => setTimeout(resolve, 10000));
      throw Error("timeout");
    }
    return { roles: { cache: [] } };
  };
  const config = settings.parse({
    capacity: 1,
    startPaused: true,
    discord: { guildId: "100000000000000001", requireMember: true },
  });
  const queue = new Queue(
    config,
    () => ({ priority: 0, reason: "standard" }),
    undefined,
    bot.checking,
    (key) => (access.cached(key) ? "allow" : "checking"),
    bot.backlogged,
  );
  queue.join({
    accountId: id,
    isPending: () => true,
    update: () => {},
    reject: () => {},
  });
  for (let i = 0; i <= 30; i++) {
    queue.tick(Date.now(), bot.scan(queue.ids()));
    t.mock.timers.tick(500);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(attempts, 2);
  assert.equal(queue.status().waiting, 1);
  assert.ok(access.cached(id));
});
for (const latency of [250, 600])
  test(
    "verified overflow survives a slow role refresh at " +
      latency +
      " ms per lookup",
    async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
      const { bot, guild, access } = fixture(t, async () => {});
      const user = "100000000000000002",
        payer = "f".repeat(32);
      access.redeem(access.code(payer), user);
      const regular = Array.from({ length: 250 }, (_, i) =>
        i.toString(16).padStart(32, "0"),
      );
      const queue = new Queue(
        settings.parse({
          capacity: 1,
          startPaused: true,
          maxWaiting: 250,
          overflow: 1,
        }),
        (key, before) => access.rank(key, before),
        undefined,
        (key) => key === payer && bot.checking(user),
      );
      const errors: string[] = [],
        messages: string[] = [];
      guild.members.fetch = async ({ user: requested }) => {
        await new Promise((resolve) => setTimeout(resolve, latency));
        return {
          roles: {
            cache: requested === user ? [{ id: "100000000000000003" }] : [],
          },
        };
      };
      for (const accountId of [...regular, payer])
        queue.join({
          accountId,
          isPending: () => true,
          update: (m) => {
            if (accountId === payer) messages.push(m);
          },
          reject: (m) => errors.push(m ?? ""),
        });
      for (let n = 0; n <= 1440; n++) {
        if (n % 10 === 0) {
          bot.scan(
            [...regular, user],
            [],
            new Set(queue.provisional().map(() => user)),
          );
          queue.tick(Date.now());
        }
        t.mock.timers.tick(50);
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.deepEqual(errors, []);
      assert.equal(queue.status().waiting, 251);
      assert.equal(access.rank(payer).priority, 90);
      assert.match(messages.at(-1) ?? "", /Priority #1/);
    },
  );
for (const latency of [100, 600])
  test(
    "250 members survive serialized " +
      latency +
      " ms lookups behind two slow calls",
    async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
      const { bot, guild, access } = fixture(t, async () => {});
      const config = settings.parse({
        capacity: 10,
        startPaused: true,
        discord: { guildId: "100000000000000001", requireMember: true },
      });
      const queue = new Queue(
        config,
        () => ({ priority: 0, reason: "standard" }),
        undefined,
        bot.checking,
        (id) => (access.cached(id) ? "allow" : "checking"),
        bot.backlogged,
      );
      const errors: string[] = [];
      const verified = new Set<string>();
      guild.members.fetch = async ({ user }) => {
        await new Promise((resolve) =>
          setTimeout(resolve, verified.size < 2 ? 10000 : latency),
        );
        verified.add(user);
        return { roles: { cache: [] } };
      };
      for (let i = 0; i < 250; i++)
        queue.join({
          accountId: i.toString(16).padStart(32, "0"),
          isPending: () => true,
          reject: (reason) => errors.push(reason ?? ""),
          update: () => {},
        });
      for (let i = 0; i <= 210 + (250 * latency) / 100; i++) {
        if (i % 5 === 0) queue.tick(Date.now(), bot.scan(queue.ids()));
        t.mock.timers.tick(100);
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.deepEqual(errors, []);
      assert.equal(queue.status().waiting, 250);
      assert.equal(verified.size, 250);
    },
  );
test("Discord's user cache stays bounded across distinct members", (t) => {
  const { options } = fixture(t, async () => {});
  const client = new Client({ ...options, intents: [] });
  t.after(() => client.destroy());
  const cache = client.users.cache;
  for (let i = 0; i < 1000; i++) cache.set(String(i), Object.create(null));
  assert.equal(cache.size, 512);
});
test("fatal disconnects report the gateway code and recovery action", async (t) => {
  const { current } = fixture(t, async () => {});
  const log = t.mock.method(console, "error", () => {});
  current.emit("shardReconnecting", 0);
  assert.equal(log.mock.callCount(), 0);
  current.emit("shardDisconnect", { code: 4004 }, 0);
  assert.match(String(log.mock.calls[0].arguments[0]), /4004.*restart/);
});
test("players arriving offline accrue healthy backlog immediately on resume", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { bot, current } = fixture(t, async () => {});
  const user = "100000000000000002";
  current.emit("shardReconnecting", 0);
  bot.scan(["busy", user]);
  t.mock.timers.tick(14600);
  current.emit("shardResume", 0);
  t.mock.timers.tick(400);
  bot.scan(["busy", user]);
  assert.equal(bot.backlogged(user), true);
  assert.equal(bot.lookup(user).waited, 400);
});
test("an unavailable guild leaves inherited roles unresolved until recovery", async (t) => {
  const { bot, guild, access } = fixture(t, async () => {});
  const id = "100000000000000002";
  guild.available = false;
  bot.scan([], [id]);
  assert.equal(access.cached(id), false);
  guild.available = true;
  bot.scan([], [id]);
  await bot.refresh(id);
  assert.equal(access.cached(id), true);
});
test("overdue role refreshes get a turn under sustained arrivals", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { bot, seen } = fixture(t, async () => {});
  const id = "100000000000000002";
  await bot.refresh(id);
  seen.clear();
  t.mock.timers.tick(30500);
  for (let tick = 0; tick < 3; tick++) {
    const fresh = Array.from({ length: 8 }, (_, i) =>
      String(200 + tick * 8 + i),
    );
    bot.scan([...fresh, id]);
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(500);
  }
  assert.ok(seen.has(id));
});
test("a checked standard member cannot reset the lookup cooldown by rejoining", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { bot, seen } = fixture(t, async () => {});
  const id = "100000000000000002";
  assert.ok(bot.checking(id));
  await bot.refresh(id);
  assert.equal(bot.checking(id), false);
  seen.clear();
  bot.scan([]);
  bot.scan([id]);
  assert.equal(seen.size, 0);
  t.mock.timers.tick(30000);
  bot.scan([id]);
  assert.equal(seen.size, 1);
});
test("linking stays hidden until command registration succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bot, current } = fixture(t, async () => {});
  let attempts = 0;
  Object.assign(current, {
    application: {
      commands: {
        create: async () => {
          if (++attempts === 1) throw Error("offline");
        },
      },
    },
  });
  current.emit("clientReady", current);
  await Promise.resolve();
  assert.equal(bot.ready(), false);
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.equal(bot.ready(), true);
  assert.equal(attempts, 2);
});
test("role refresh reaches the tail even when earlier checks come due", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { bot, seen } = fixture(t, async () => {});
  const ids = Array.from(
    { length: 600 },
    (_, i) => "1" + String(i).padStart(17, "0"),
  );
  for (let i = 0; i < 80; i++) {
    bot.scan(ids);
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(500);
  }
  assert.equal(seen.size, 600);
});
test("transient bot login retries stop on invalid credentials", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  fixture(t, async () => {
    attempts++;
    if (attempts === 1) throw Error("offline");
    throw Object.assign(Error("bad token"), { code: "TokenInvalid" });
  });
  await Promise.resolve();
  t.mock.timers.tick(5000);
  await Promise.resolve();
  t.mock.timers.tick(120000);
  assert.equal(attempts, 2);
});
test("Discord verifies the guild, links the invoking user and resolves the highest role", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rqueue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const access = new Access(join(dir, "access.json"));
  const guildId = "100000000000000001",
    user = "100000000000000002",
    role = "100000000000000003",
    id = "af".repeat(16);
  const client = new EventEmitter();
  const guild = {
    available: true,
    members: {
      fetch: async ({
        user: requested,
        cache,
        force,
      }: {
        user: string;
        cache: boolean;
        force: boolean;
      }) => {
        assert.equal(cache, false);
        assert.equal(force, true);
        assert.equal(requested, user);
        return { roles: { cache: [{ id: guildId }, { id: role }] } };
      },
    },
  };
  const sdk = {
    Options,
    Client: class {
      constructor() {
        return Object.assign(client, {
          rest: new EventEmitter(),
          guilds: { cache: new Map([[guildId, guild]]) },
          isReady: () => true,
          login: async () => {},
          destroy: async () => {},
        });
      }
    },
    GatewayIntentBits: { Guilds: 1 },
    MessageFlags: { Ephemeral: 64 },
  };
  const bot = discord(
    { guildId, roles: { [guildId]: 100, [role]: 45 } },
    access,
    "stub",
    sdk as unknown as typeof import("discord.js"),
  );
  const code = access.code(id);
  const replies: string[] = [];
  const action = {
    commandName: "link",
    isChatInputCommand: () => true,
    user: { id: user },
    options: { getString: () => code },
    reply: ({ content }: { content: string }) => replies.push(content),
  };
  client.emit("interactionCreate", { ...action, guildId: "wrong" });
  assert.equal(access.linked(id), undefined);
  client.emit("interactionCreate", { ...action, guildId });
  await bot.refresh(user);
  assert.equal(access.linked(id), user);
  assert.equal(access.rank(id).priority, 45);
  assert.match(replies[0], /linked/);
  bot.stop();
});
test("registration retries after the default SDK global offset without another backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let elapsed = 0,
    calls = 0;
  t.mock.method(Date, "now", () => 7200000 + elapsed);
  const { bot, current, transport, options } = fixture(
    t,
    async () => {},
    undefined,
    () => elapsed,
  );
  const rest = new REST(options.rest).setToken("stub");
  const path =
    "/applications/100000000000000004/guilds/100000000000000001/commands";
  Object.assign(current, {
    rest,
    application: { commands: { create: () => rest.post(path) } },
  });
  transport.makeRequest = async () => {
    calls++;
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (calls === 1) headers["retry-after"] = "7";
    if (calls === 2) {
      headers["retry-after"] = "30";
      headers["x-ratelimit-global"] = "true";
    }
    return new Response("{}", { status: calls <= 2 ? 429 : 200, headers });
  };
  const advance = async (ms: number) => {
    elapsed += ms;
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
    bot.scan([]);
  };
  current.emit("clientReady", current);
  await advance(0);
  await advance(3000);
  const member = rest.get(
    "/guilds/100000000000000001/members/100000000000000002",
  );
  await advance(0);
  await advance(4050);
  await advance(25950);
  assert.equal(calls, 2);
  await advance(150);
  assert.ok(bot.ready());
  await member;
});
