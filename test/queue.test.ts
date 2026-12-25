import test from "node:test";
import assert from "node:assert/strict";
import { Queue } from "../src/queue";
import { settings, type Config } from "../src/config";

const id = (n: number) => n.toString(16).padStart(32, "0");
function setup(options: Partial<Config> = {}) {
  const ranks = new Map<string, number>();
  const order: number[] = [];
  const checking = new Set<string>();
  const queue = new Queue(
    settings.parse({ capacity: 12, intervalMs: 0, ...options }),
    (id) => ({ priority: ranks.get(id) ?? 0, reason: "test" }),
    undefined,
    (id) => checking.has(id),
  );
  function join(n: number, priority = 0) {
    let pending = true;
    const messages: string[] = [],
      errors: string[] = [];
    ranks.set(id(n), priority);
    const done = queue.join({
      accountId: id(n),
      update: (m) => messages.push(m),
      isPending: () => pending,
      reject: (m) => {
        errors.push(m ?? "");
      },
    });
    if (done)
      void done.then(() => {
        if (pending && !errors.length) order.push(n);
      });
    return {
      done,
      messages,
      errors,
      cancel: () => {
        pending = false;
      },
    };
  }
  return { queue, join, order, ranks, checking };
}
test("two priority turns then a standard turn, FIFO within each rank", async () => {
  const { queue, join, order } = setup();
  join(1);
  join(2);
  join(3, 20);
  join(4, 40);
  join(5, 20);
  join(6, 20);
  for (let i = 0; i < 6; i++) queue.tick(i);
  await Promise.resolve();
  assert.deepEqual(order, [4, 3, 1, 5, 6, 2]);
});
test("last slot is held until connection, rejection timeout or disconnect", async () => {
  const { queue, join, order } = setup({ capacity: 1 });
  join(1);
  join(2);
  queue.tick(0);
  queue.tick(1);
  assert.equal(queue.status().admitting, 1);
  assert.equal(join(1).errors.length, 1);
  queue.connected(id(1));
  queue.tick(40000);
  assert.equal(queue.status().waiting, 1);
  queue.disconnected(id(1), 40001);
  queue.tick(40002);
  await Promise.resolve();
  assert.deepEqual(order, [1, 2]);
});
test("a released request still pending at 30 seconds keeps its public seat", () => {
  const { queue, join } = setup({ capacity: 2, reserved: 1, intervalMs: 1500 });
  const first = join(1);
  join(2);
  queue.tick(0);
  queue.tick(29999);
  assert.equal(queue.status().waiting, 1);
  queue.tick(30000);
  assert.equal(queue.status().waiting, 1);
  first.cancel();
  queue.tick(30500);
  assert.equal(queue.status().waiting, 1);
  queue.tick(31500);
  assert.equal(queue.status().waiting, 0);
});
test("an early eligible player fills a reserve before blocking public access", () => {
  const { queue, join } = setup({ capacity: 3, reserved: 1 });
  join(1, 90);
  queue.tick(0);
  queue.connected(id(1));
  join(2);
  join(3);
  queue.tick(1);
  queue.tick(2);
  assert.equal(queue.status().waiting, 0);
});
test("lookup allows a late role and cannot stall admission forever", async () => {
  const { queue, join, ranks, order } = setup();
  join(1);
  join(2);
  queue.tick(0, true);
  ranks.set(id(2), 90);
  queue.tick(500, false);
  queue.tick(1000, true);
  queue.tick(3000, true);
  await Promise.resolve();
  assert.deepEqual(order, [2, 1]);
});
test("a public opening gets a fresh lookup window after reserve-only waiting", async () => {
  const { queue, join, order, ranks } = setup({ capacity: 2, reserved: 1 });
  queue.connected(id(1));
  join(2);
  queue.tick(0, true);
  queue.tick(2001, true);
  join(3);
  queue.disconnected(id(1), 2100);
  queue.tick(2100, true);
  assert.equal(queue.status().admitting, 0);
  ranks.set(id(3), 50);
  queue.tick(2600, false);
  await Promise.resolve();
  assert.deepEqual(order, [3]);
});
test("a new account immediately reuses a cancelled place", () => {
  const { join } = setup({ maxWaiting: 1 });
  join(1).cancel();
  assert.deepEqual(join(2).errors, []);
});
test("provisional overflow gives way when the role check finds no priority", () => {
  const { join, queue, checking } = setup({ maxWaiting: 1, overflow: 1 });
  queue.paused = true;
  join(1);
  checking.add(id(2));
  const link = join(2);
  assert.equal(queue.status().waiting, 2);
  checking.clear();
  assert.deepEqual(join(3, 50).errors, []);
  assert.match(link.errors[0], /Queue full/);
});
test("provisional overflow expires unless verified or a normal place opens", () => {
  for (const outcome of ["timeout", "verified", "vacancy"]) {
    const { join, queue, checking, ranks } = setup({
      maxWaiting: 1,
      overflow: 1,
    });
    queue.paused = true;
    const first = join(1);
    checking.add(id(2));
    const second = join(2);
    if (outcome === "verified") ranks.set(id(2), 90);
    if (outcome === "vacancy") first.cancel();
    queue.tick(Date.now() + 10001);
    assert.equal(second.errors.length, outcome === "timeout" ? 1 : 0);
  }
});
test("a revoked overflow rank frees space for the next eligible player", () => {
  const { queue, join, ranks } = setup({ maxWaiting: 1, overflow: 1 });
  queue.paused = true;
  join(1);
  const former = join(2, 50);
  ranks.delete(id(2));
  assert.deepEqual(join(3, 90).errors, []);
  assert.match(former.errors[0], /Queue full/);
  assert.deepEqual(queue.ids(), [id(1), id(3)]);
});
test("a former supporter keeps a place after moving out of overflow", () => {
  const { queue, join, ranks } = setup({ maxWaiting: 1, overflow: 1 });
  queue.paused = true;
  const first = join(1);
  const former = join(2, 50);
  first.cancel();
  ranks.delete(id(2));
  queue.tick(500);
  assert.deepEqual(former.errors, []);
  assert.deepEqual(queue.ids(), [id(2)]);
});
test("overflow eligibility ends with reconnect grace", () => {
  const { queue, join } = setup({
    maxWaiting: 1,
    overflow: 1,
    reconnectSeconds: 1,
  });
  queue.paused = true;
  queue.connected(id(2));
  const now = Date.now();
  queue.disconnected(id(2), now);
  join(1);
  const returning = join(2);
  assert.equal(queue.status().waiting, 2);
  queue.tick(now + 1000);
  assert.match(returning.errors[0], /Queue full/);
});
test("provisional players see their lane immediately after verification", () => {
  const { queue, join, ranks, checking } = setup({
    maxWaiting: 1,
    overflow: 1,
  });
  queue.paused = true;
  join(1);
  checking.add(id(2));
  const second = join(2);
  queue.tick(1);
  assert.match(second.messages[0], /Checking Discord priority/);
  ranks.set(id(2), 90);
  checking.clear();
  queue.tick(501);
  assert.match(second.messages[1], /Priority #1/);
});
test("overflow is bounded and stale requests can rejoin immediately", () => {
  const { queue, join } = setup({ maxWaiting: 1, overflow: 1 });
  join(1).cancel();
  assert.deepEqual(join(1).errors, []);
  assert.ok(join(2).errors.length);
  assert.deepEqual(join(3, 90).errors, []);
  assert.ok(join(4, 100).errors.length);
  const second = setup({ capacity: 1 });
  const first = second.join(1);
  second.queue.tick(0);
  first.cancel();
  assert.deepEqual(second.join(1).errors, []);
});
test("a cancelled admission never earns reconnect priority", async () => {
  const { queue, join, order } = setup({ capacity: 1 });
  const first = join(1);
  queue.tick(0);
  await first.done;
  first.cancel();
  join(2, 50);
  join(1);
  queue.tick(500);
  queue.tick(1500);
  await Promise.resolve();
  assert.deepEqual(order, [1, 2]);
});
test("an inherited occupant can claim a reserve once Discord resolves", () => {
  const { queue, join, ranks } = setup({ capacity: 2, reserved: 1 });
  queue.connected(id(1));
  join(2);
  queue.tick(0);
  assert.equal(queue.status().waiting, 1);
  ranks.set(id(1), 90);
  queue.restore(id(1));
  queue.tick(500);
  assert.equal(queue.status().waiting, 0);
});
test("a host decision before playerConnected does not release the seat twice", async () => {
  const { queue, join, order } = setup({ capacity: 1 });
  const first = join(1);
  join(2);
  queue.tick(0);
  await first.done;
  first.cancel();
  queue.tick(500);
  const retry = join(1);
  queue.tick(1000);
  queue.connected(id(1));
  queue.tick(2000);
  await Promise.resolve();
  assert.deepEqual(order, [1]);
  assert.deepEqual(retry.errors, ["Account already online"]);
  assert.equal(queue.status().waiting, 1);
});
test("a held retry does not start the next lookup window", async () => {
  const { queue, join, order } = setup({ capacity: 2 });
  const first = join(1);
  queue.tick(0);
  await first.done;
  first.cancel();
  join(1);
  queue.tick(500, true);
  join(2);
  queue.tick(1500, true);
  queue.tick(2500, true);
  await Promise.resolve();
  assert.deepEqual(order, [1]);
  queue.tick(3500, true);
  await Promise.resolve();
  assert.deepEqual(order, [1, 1]);
});
test("reserves never admit standard players", async () => {
  const { queue, join, order } = setup({ capacity: 2, reserved: 1 });
  join(1);
  queue.tick(0);
  queue.connected(id(1));
  join(2);
  join(3, 80);
  queue.tick(1);
  assert.equal(queue.status().waiting, 2);
  join(4, 90);
  queue.tick(2);
  queue.connected(id(4));
  queue.disconnected(id(1), 10);
  queue.tick(11);
  await Promise.resolve();
  assert.deepEqual(order, [1, 4, 3]);
});
test("paused queue still refreshes, cleans up cancellations and rejects duplicate or excess joins", async () => {
  const { queue, join } = setup({ maxWaiting: 2 });
  queue.paused = true;
  const a = join(1);
  assert.ok(join(1).errors.length);
  const b = join(2);
  assert.ok(join(3).errors.length);
  for (let t = 0; t <= 40000; t += 500) queue.tick(t);
  assert.equal(a.messages.length, 5);
  b.cancel();
  queue.tick(40001);
  await b.done;
  assert.equal(queue.status().waiting, 1);
  queue.stop();
  await a.done;
  assert.match(a.errors[0], /restarting/);
});
test("single reconnect boost and cooldown", async () => {
  const { queue, join, order } = setup({ capacity: 1 });
  queue.connected(id(1));
  join(2);
  queue.disconnected(id(1), 10);
  join(1);
  queue.tick(11);
  queue.connected(id(1));
  queue.disconnected(id(1), 15);
  join(1);
  queue.tick(16);
  await Promise.resolve();
  assert.deepEqual(order, [1, 2]);
});
test("role change while waiting keeps original arrival on downgrade", async () => {
  const { queue, join, order, ranks } = setup();
  join(1, 60);
  join(2);
  join(3);
  ranks.delete(id(1));
  ranks.set(id(3), 30);
  queue.tick(1);
  queue.tick(2);
  await Promise.resolve();
  assert.deepEqual(order, [3, 1]);
});
test("interval prevents bursts and invalid reserves fail validation", () => {
  assert.throws(() => setup({ capacity: 2, reserved: 2 }));
  const { queue, join } = setup({ intervalMs: 3000 });
  join(1);
  join(2);
  queue.tick(1);
  queue.tick(3000);
  assert.equal(queue.status().waiting, 1);
  queue.tick(3001);
  assert.equal(queue.status().waiting, 0);
});
test("list labels nicknames as unverified and counts only confirmed joins", () => {
  const queue = new Queue(settings.parse({ capacity: 3 }), () => ({
    priority: 0,
    reason: "standard",
  }));
  queue.connected(id(1), true);
  queue.join(
    {
      nickname: "Bob\n\x1b",
      accountId: id(2),
      isPending: () => true,
      update: () => {},
      reject: () => {},
    },
    1000,
  );
  assert.deepEqual(queue.list(3500), [
    {
      id: id(2),
      unverifiedNickname: "Bob",
      lane: "standard",
      rank: 0,
      waitSeconds: 2,
    },
  ]);
  queue.tick(3500);
  assert.equal(queue.status().admitted, 0);
  queue.connected(id(2));
  queue.connected(id(2));
  assert.equal(queue.status().admitted, 1);
  queue.join({
    accountId: id(2),
    isPending: () => true,
    update: () => {},
    reject: () => {},
  });
  assert.equal(queue.status().rejected, 1);
});
test("boosts go first in staff order and preserve the next standard turn", async () => {
  const { queue, join, order } = setup({ priorityTurns: 1 });
  join(1);
  join(2, 90);
  join(3, 80);
  join(4);
  const fifth = join(5);
  queue.tick(0);
  queue.paused = true;
  assert.ok(queue.boost(id(5), 5, true));
  assert.ok(queue.boost(id(4), 4, true));
  assert.equal(queue.boost(id(5), 5, true), false);
  queue.tick(1);
  assert.match(fifth.messages.at(-1)!, /Paused .*Boosted #1/);
  assert.equal(queue.roster(1).find((r) => r.id === id(4))?.position, 2);
  queue.paused = false;
  for (let now = 2; now <= 5; now++) queue.tick(now);
  await Promise.resolve();
  assert.deepEqual(order, [2, 5, 4, 1, 3]);
  assert.equal(queue.selection(id(5)), null);
});
test("boosts cannot claim reserved slots, exceed capacity or skip admission intervals", async () => {
  const { queue, join, order } = setup({
    capacity: 2,
    reserved: 1,
    intervalMs: 500,
  });
  queue.connected(id(1));
  join(2);
  join(3, 90);
  queue.boost(id(2), 1, true);
  queue.tick(0);
  queue.tick(100);
  await Promise.resolve();
  assert.deepEqual(order, [3]);
  queue.disconnected(id(1), 200);
  queue.tick(499);
  await Promise.resolve();
  assert.deepEqual(order, [3]);
  queue.tick(500);
  await Promise.resolve();
  assert.deepEqual(order, [3, 2]);
});
test("removing a boost preserves original FIFO order", async () => {
  const { queue, join, order } = setup();
  join(1);
  join(2);
  join(3);
  assert.ok(queue.boost(id(2), 2, true));
  assert.ok(queue.boost(id(2), 2, false));
  for (let n = 0; n < 3; n++) queue.tick(n);
  await Promise.resolve();
  assert.deepEqual(order, [1, 2, 3]);
});
test("boosted players still need Discord clearance", async () => {
  let checking = true;
  const errors: string[] = [];
  const queue = new Queue(
    settings.parse({ capacity: 2 }),
    () => ({ priority: 0, reason: "test" }),
    undefined,
    undefined,
    () => (checking ? "checking" : "role"),
  );
  void queue.join(
    {
      accountId: id(1),
      isPending: () => true,
      update: () => {},
      reject: (message) => errors.push(message ?? ""),
    },
    0,
  );
  assert.ok(queue.boost(id(1), 1, true));
  queue.tick(0);
  assert.equal(queue.status().admitting, 0);
  assert.equal(queue.list(0)[0].lane, "checking");
  checking = false;
  queue.tick(1);
  assert.match(errors[0], /role/);
  assert.equal(queue.selection(id(1)), null);
});
