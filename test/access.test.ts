import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue } from "../src/queue";
import { settings } from "../src/config";
import { Access } from "../src/access";

const id = "ab".repeat(16),
  other = "cd".repeat(16),
  discord = "123456789012345678";
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rq-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1;
  const load = () => new Access(join(dir, "access.json"), () => now);
  return {
    access: load(),
    load,
    time: (value: number) => {
      now = value;
    },
  };
}
test("a link hint uses one clock reading at the expiry boundary", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rq-time-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 0;
  const access = new Access(join(dir, "access.json"), () => now++);
  const code = access.code(id);
  now = 119999;
  assert.equal(access.linkHint(id), "/link " + code + " (1s left)");
  assert.match(access.linkHint(id), /120s left/);
});
test("a delayed tick uses the actual membership check time for admission", (t) => {
  for (const when of [14999, 15000, 15001]) {
    const { access, time } = setup(t);
    access.redeem(access.code(id), discord);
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
    );
    const errors: string[] = [];
    queue.join(
      {
        accountId: id,
        isPending: () => true,
        update: () => {},
        reject: (m) => errors.push(m ?? ""),
      },
      0,
    );
    queue.tick(0);
    time(when);
    access.cache(discord, 0, []);
    time(15500);
    queue.tick(15500);
    assert.equal(queue.status().admitting, when < 15000 ? 1 : 0);
    assert.equal(errors.length, when < 15000 ? 0 : 1);
  }
});
test("membership rechecks replace the previous lane message immediately", (t) => {
  const { access, time } = setup(t);
  access.redeem(access.code(id), discord);
  access.cache(discord, 0, []);
  const { join, queue, messages } = gated(access, { requireMember: true });
  join();
  time(59999);
  queue.tick(59999);
  assert.match(messages[0], /Standard/);
  time(60001);
  queue.tick(60001);
  assert.match(messages[1], /Checking Discord access/);
});
test("retry backlog pauses the remaining verification budget without resetting it", () => {
  let backlog = false;
  const errors: string[] = [];
  const queue = new Queue(
    settings.parse({
      capacity: 1,
      discord: { guildId: "100000000000000001", requireMember: true },
    }),
    () => ({ priority: 0, reason: "test" }),
    undefined,
    undefined,
    () => "checking",
    () => backlog,
  );
  queue.join(
    {
      accountId: id,
      isPending: () => true,
      update: () => {},
      reject: (m) => errors.push(m ?? ""),
    },
    0,
  );
  queue.tick(0);
  backlog = true;
  queue.tick(10000);
  queue.tick(20000);
  assert.equal(queue.status().waiting, 1);
  backlog = false;
  queue.tick(21000);
  queue.tick(25999);
  assert.deepEqual(errors, []);
  queue.tick(26000);
  assert.match(errors[0], /Could not verify/);
});
test("overflow uses the time priority arrived even when the next tick is late", (t) => {
  for (const when of [9999, 10001]) {
    const { access, time } = setup(t);
    access.redeem(access.code(other), discord);
    const queue = new Queue(
      settings.parse({
        capacity: 1,
        maxWaiting: 1,
        overflow: 1,
        startPaused: true,
      }),
      (key, before) => access.rank(key, before),
      undefined,
      () => true,
    );
    const messages: string[] = [],
      errors: string[] = [];
    for (const accountId of [id, other])
      queue.join(
        {
          accountId,
          isPending: () => true,
          update: (m) => messages.push(m),
          reject: (m) => errors.push(m ?? ""),
        },
        0,
      );
    queue.tick(1);
    assert.ok(messages.some((m) => m.includes("Checking Discord priority")));
    time(when);
    access.cache(discord, 90, []);
    access.manual(other, 50, null);
    queue.tick(10400);
    assert.equal(errors.length, when < 10000 ? 0 : 1);
    assert.equal(access.rank(other).priority, 90);
  }
});
test("overflow keeps the original grant time only across uninterrupted revisions", (t) => {
  for (const mode of ["upgrade", "expiry", "revoke"]) {
    const { access, time } = setup(t);
    time(9900);
    access.manual(id, 25, mode === "expiry" ? 10010 : null);
    if (mode === "revoke") access.manual(id, 0, null);
    time(10010);
    access.manual(id, 90, null);
    assert.equal(access.rank(id, 10000).priority, mode === "upgrade" ? 90 : 0);
    assert.equal(access.rank(id).priority, 90);
  }
});
const payment = {
  source: "store",
  id: "order_97",
  accountId: id,
  priority: 40,
  active: true,
  revision: 1,
  expiresAt: 1000,
};
test("a failed unlink preserves the saved identity and cached priority", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rq-unlink-"));
  const access = new Access(join(dir, "access.json"));
  access.redeem(access.code(id), discord);
  access.cache(discord, 40, []);
  rmSync(dir, { recursive: true, force: true });
  assert.throws(() => access.unlink(id), { code: "ENOENT" });
  assert.equal(access.linked(id), discord);
  assert.equal(access.rank(id).priority, 40);
});
test("a rollback before expiry cannot extend the original grant", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rq-clock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let elapsed = 0,
    wall = 900;
  const access = new Access(
    join(dir, "access.json"),
    () => elapsed,
    () => wall,
  );
  access.apply(payment);
  wall = 700;
  elapsed = 99;
  assert.equal(access.rank(id).priority, 40);
  elapsed = 100;
  assert.equal(access.rank(id).priority, 0);
});
for (const state of ["active", "expired", "corrected"])
  test(
    "a fresh timed manual grant after clock rollback replaces the previous deadline (" +
      state +
      ")",
    (t) => {
      const dir = mkdtempSync(join(tmpdir(), "rq-grant-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      let elapsed = 0,
        wall = 10000000;
      const access = new Access(
        join(dir, "access.json"),
        () => elapsed,
        () => wall,
      );
      const hour = 3600000;
      access.manual(id, 30, wall + hour);
      if (state === "expired") elapsed += hour;
      if (state === "corrected") wall += 2 * hour;
      assert.equal(access.rank(id).priority, state === "active" ? 30 : 0);
      wall -= 2 * hour;
      access.manual(id, 50, wall + hour);
      assert.equal(access.rank(id).priority, 50);
      elapsed += hour - 1;
      assert.equal(access.rank(id).priority, 50);
      elapsed++;
      assert.equal(access.rank(id).priority, 0);
    },
  );
test("paid expiry follows wall time while admission cutoffs use elapsed time", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rq-clock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let wall = 800;
  const access = new Access(
    join(dir, "access.json"),
    () => 50,
    () => wall,
  );
  access.apply(payment);
  assert.equal(access.rank(id, 50).priority, 0);
  assert.equal(access.rank(id, 51).priority, 40);
  wall = 1100;
  assert.equal(access.rank(id).priority, 0);
  wall = 900;
  assert.equal(access.rank(id).priority, 0);
  assert.equal(access.apply(payment), "duplicate");
  assert.equal(access.rank(id).priority, 0);
  access.apply({ ...payment, revision: 2, priority: 60 });
  assert.equal(access.rank(id).priority, 0);
  access.apply({ ...payment, revision: 3, expiresAt: 950 });
  assert.equal(access.rank(id).priority, 0);
  access.apply({ ...payment, revision: 4, expiresAt: 2000 });
  assert.equal(access.rank(id).priority, 40);
});
test("a full queue offers a usable Discord code and admission preserves existing codes", (t) => {
  const { access, time } = setup(t);
  const queue = new Queue(
    settings.parse({ capacity: 1, maxWaiting: 1 }),
    (account) => access.rank(account),
    (account) => " | Discord " + access.linkHint(account),
  );
  const messages: string[] = [];
  const join = (accountId: string) =>
    queue.join({
      accountId,
      isPending: () => true,
      update: (m) => messages.push(m),
      reject: (m) => messages.push(m ?? ""),
    });
  queue.paused = true;
  join(id);
  queue.tick(1);
  join(other);
  assert.match(messages[1], /Queue full.*\/link [a-f0-9]{16}/);
  const first = messages[0].split("/link ")[1].slice(0, 16);
  const rejected = messages[1].split("/link ")[1].slice(0, 16);
  assert.ok(access.redeem(rejected, discord));
  queue.paused = false;
  queue.tick(501);
  queue.connected(id);
  time(119001);
  assert.equal(access.linkHint(id), "/link " + first + " (1s left)");
  assert.ok(access.redeem(first, "123456789012345679"));
});
const guildId = "123456789012345670";
const role = "123456789012345671";
function gated(access: Access, options: Record<string, unknown>, ready = true) {
  const config = settings.parse({
    capacity: 2,
    startPaused: true,
    queueName: "Test Queue",
    discord: { guildId, inviteCode: "example", ...options },
  });
  const queue = new Queue(
    config,
    (key) => access.rank(key),
    (key) => (ready ? " | Discord " + access.linkHint(key) : ""),
    undefined,
    (key) => access.admission(key, config.discord),
  );
  const errors: string[] = [],
    messages: string[] = [];
  const join = () =>
    queue.join(
      {
        accountId: id,
        isPending: () => true,
        reject: (m) => errors.push(m ?? ""),
        update: (m) => messages.push(m),
      },
      0,
    );
  return { queue, join, errors, messages };
}
test("required linking rejects paid and returning accounts until they redeem the code", (t) => {
  const { access } = setup(t);
  access.manual(id, 100, null);
  const { queue, join, errors, messages } = gated(access, {
    requireLink: true,
  });
  queue.connected(id);
  queue.disconnected(id, 0);
  join();
  assert.match(errors[0], /\/link [a-f0-9]{16} .*discord.gg\/example/);
  assert.equal(queue.status().waiting, 0);
  assert.ok(access.redeem(access.code(id), discord));
  join();
  queue.tick(500);
  assert.match(messages[0], /Test Queue \| Paused/);
  access.unlink(id);
  queue.paused = false;
  queue.tick(1000);
  assert.equal(errors.length, 2);
  assert.equal(queue.status().admitting, 0);
});
test("link-only access accepts saved links while offline and denies new unlinked accounts", (t) => {
  const { access } = setup(t);
  const { join, errors, queue } = gated(access, { requireLink: true }, false);
  join();
  assert.match(errors[0], /unavailable/);
  access.redeem(access.code(id), discord);
  join();
  queue.paused = false;
  queue.tick(0);
  assert.equal(queue.status().admitting, 1);
});
test("a delayed scheduler tick preserves the confirmed Discord denial reason", (t) => {
  for (const roles of [null, []]) {
    const { access, time } = setup(t);
    access.redeem(access.code(id), discord);
    const { queue, join, errors } = gated(access, { allowedRoles: [role] });
    join();
    queue.tick(0);
    time(14999);
    access.cache(discord, 0, roles);
    time(15500);
    queue.tick(15500);
    assert.match(
      errors[0],
      roles === null ? /Join the Discord server/ : /role is missing/,
    );
    assert.equal(queue.status().waiting, 0);
  }
});
test("membership requires a positive Discord result even for an independent grant", (t) => {
  const { access, time } = setup(t);
  access.redeem(access.code(id), discord);
  access.manual(id, 100, null);
  const { join, queue, errors, messages } = gated(access, {
    requireMember: true,
  });
  queue.paused = false;
  join();
  queue.tick(0);
  assert.match(messages[0], /Checking Discord/);
  queue.tick(15000);
  assert.match(errors[0], /Could not verify/);
  access.cache(discord, 0, null);
  join();
  assert.match(errors[1], /Join the Discord/);
  access.cache(discord, 0, []);
  join();
  time(61000);
  queue.tick(61000);
  assert.equal(queue.status().admitting, 0);
  access.cache(discord, 0, []);
  queue.tick(61500);
  assert.equal(queue.status().admitting, 1);
});
test("any allowed role qualifies and role loss before admission prevents entry", (t) => {
  const { access } = setup(t);
  const { join, queue, errors } = gated(access, {
    allowedRoles: [role, guildId + "1"],
  });
  join();
  assert.match(errors[0], /Link Discord/);
  access.redeem(access.code(id), discord);
  access.cache(discord, 0, [role]);
  join();
  queue.tick(0);
  access.cache(discord, 90, [guildId]);
  queue.paused = false;
  queue.tick(500);
  assert.match(errors[1], /role is missing/);
  access.cache(discord, 0, [guildId + "1"]);
  join();
  queue.tick(1000);
  assert.equal(queue.status().admitting, 1);
});
test("owner settings reject unsafe queue names, invalid invites and everyone as an access role", () => {
  for (const queueName of [
    "test\nline",
    "A\u2028B",
    "\u2028Queue\u2029",
    "\nQueue",
    "A\u2029B",
    "A\u0085B",
    "x".repeat(65),
    " ",
  ])
    assert.throws(() => settings.parse({ capacity: 2, queueName }));
  for (const options of [
    { inviteCode: "https://example.com" },
    { allowedRoles: [guildId] },
    { requireMember: "false" },
  ])
    assert.throws(() =>
      settings.parse({ capacity: 2, discord: { guildId, ...options } }),
    );
});
test("payments persist and late retries cannot undo a refund", (t) => {
  const { access, load } = setup(t);
  assert.equal(access.apply(payment), "applied");
  assert.equal(access.apply(payment), "duplicate");
  assert.equal(load().rank(id).priority, 40);
  assert.throws(() => access.apply({ ...payment, priority: 20 }));
  assert.throws(() =>
    access.apply({ ...payment, revision: 2, accountId: other }),
  );
  access.apply({ ...payment, active: false, revision: 3 });
  const next = load();
  assert.equal(next.apply({ ...payment, revision: 2 }), "stale");
  assert.equal(next.rank(id).priority, 0);
});
test("link codes expire, bind once and cannot be shared across accounts", (t) => {
  const { access, load, time } = setup(t);
  const code = access.code(id);
  time(120001);
  assert.equal(access.redeem(code, discord), false);
  const fresh = access.code(id);
  assert.ok(access.redeem(fresh, discord));
  assert.equal(access.redeem(fresh, discord), false);
  assert.equal(access.redeem(access.code(other), discord), false);
  assert.equal(load().linked(id), discord);
  access.unlink(id);
  assert.equal(load().linked(id), undefined);
});
test("highest active verified rank wins and cached roles expire", (t) => {
  const { access, time } = setup(t);
  access.cache(discord, 75);
  assert.equal(access.rank(id).priority, 0);
  access.redeem(access.code(id), discord);
  access.manual(id, 10, null);
  access.apply(payment);
  assert.equal(access.rank(id).priority, 75);
  access.cache(discord, 0);
  assert.equal(access.rank(id).priority, 40);
  time(1000);
  assert.equal(access.rank(id).priority, 10);
  access.cache(discord, 65);
  time(61000);
  assert.equal(access.rank(id).priority, 10);
  access.manual(id, 0, null);
  assert.equal(access.rank(id).priority, 0);
});
test("Discord grants follow the verified link and require a single target", (t) => {
  const { access } = setup(t);
  assert.throws(() => access.apply({ ...payment, discordId: discord }));
  access.apply({ ...payment, accountId: undefined, discordId: discord });
  assert.equal(access.rank(id).priority, 0);
  access.redeem(access.code(id), discord);
  assert.equal(access.rank(id).priority, 40);
  access.unlink(id);
  assert.equal(access.rank(id).priority, 0);
});

test("a manual revoke survives clock correction and restart", (t) => {
  const { access, time, load } = setup(t);
  access.manual(id, 50, 3600001);
  time(7200001);
  assert.equal(access.rank(id).priority, 0);
  assert.equal(access.manual(id, 0, null), "applied");
  time(2);
  const restored = load();
  assert.equal(restored.rank(id).priority, 0);
  assert.equal(restored.manual(id, 0, null), "unchanged");
});
