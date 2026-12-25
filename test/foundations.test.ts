import { diagnose } from "../src/foundations/diagnostics";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { staff, grades } from "../src/foundations/staff";
import { panel, ticketWarning } from "../src/foundations/menu";
import { screens } from "../src/foundations/screens";
import { database } from "../src/foundations/audit";
import { controls } from "../src/control";
import { Access, ordinary } from "../src/access";
import { Queue } from "../src/queue";
import { settings } from "../src/config";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const actor = "ab".repeat(16),
  id = "cd".repeat(16);

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rq-panel-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const name of ["Imports", "PlayerManager"])
      Reflect.deleteProperty(globalThis, name);
  });
  const player = { id: 1, accountId: actor, nickname: "Staff" } as Player;
  const principal = {
    provider: "host-account",
    subject: actor,
    trust: "verified",
  };
  const state = {
    grade: 3,
    active: true,
    fail: false,
    demote: false,
    replaced: false,
    missing: false,
    onlineId: 2,
    insert: () => {},
    failUpdate: false,
    snapshot: "",
  };
  const log: string[] = [];
  const config = settings.parse({ capacity: 2 });
  const access = new Access(join(dir, "access.json"));
  const queue = new Queue(config, () => ordinary);
  const controlsApi = controls(
    queue,
    access,
    config,
    () => [],
    () => {},
  );
  const api = controlsApi.api;
  const resources: Record<string, unknown> = {
    "hmp-core": {
      sessions: { get: () => ({ principal, connectedAt: "start" }) },
      groups: {
        staff: async (_: unknown, rules: { minimumGrade: number }[]) =>
          state.grade >= rules[0].minimumGrade,
      },
      tickets: { required: () => true, list: () => [] },
    },
    "hmp-admin": { permissions: { has: async () => true } },
    "hmp-mysql": {
      migrate: async () => {},
      query: async () => [],
      prepare: async (sql: string, params: unknown[]) => {
        if (sql.startsWith("INSERT")) {
          state.insert();
          if (state.fail) throw Error("offline");
          if (state.demote) state.grade = 1;
          if (state.replaced) access.manual(id, 80, null);
          assert.equal(params[0], actor);
          log.push("pending");
          return { insertId: 1 };
        }
        if (state.failUpdate)
          throw Object.assign(Error("private"), { code: "ECONNRESET" });
        state.snapshot = String(params[2]);
        log.push(String(params[0]));
        return { affectedRows: 1 };
      },
    },
    "r-queue": { control: api },
  };
  Object.assign(globalThis, {
    Imports: { get: (key: string) => resources[key] },
    PlayerManager: {
      getAll: () =>
        state.missing
          ? []
          : [{ id: state.onlineId, accountId: id, nickname: "Player" }],
    },
  });
  const user = staff(
    player,
    { view: 1, history: 2, control: 3, boost: 3, grant: 3, unlink: 3 },
    () => state.active,
  );
  const view = panel(user, database());
  return {
    view,
    api,
    queue,
    log,
    state,
    principal,
    access,
    resources,
    dir,
  };
}

function waitForSlot(queue: Queue) {
  let pending = true;
  void queue.join(
    {
      accountId: id,
      isPending: () => pending,
      update: () => {},
      reject: () => {},
    },
    0,
  );
  return () => {
    pending = false;
  };
}

test("verified staff can grant and revoke through a logged dashboard action", async (t) => {
  const { view, log, api } = setup(t);
  const snap = await view.snapshot();
  assert.equal(snap.online.length, 1);
  const target = snap.online[0];
  const prompt = await view.prepare({
    action: "grant",
    id: target.id,
    online: true,
    session: target.session,
    priority: 50,
    minutes: 5,
    reason: "Support request",
  });
  assert.match(prompt.text, /manual rank 50 for 5 minutes/);
  assert.equal(
    await view.confirm(prompt.token, true),
    "Rank 50 (manual). Discord unlinked.",
  );
  const next = await view.snapshot();
  assert.equal(next.online[0].manual?.active, true);
  const revoke = await view.prepare({
    action: "revoke",
    id: target.id,
    online: true,
    session: target.session,
    reason: "Support request",
  });
  await view.confirm(revoke.token, true);
  assert.deepEqual(log, ["pending", "completed", "pending", "completed"]);
  assert.equal(api.inspect(id).manual?.active, false);
  assert.match(ticketWarning(), /15 minutes/);
});

for (const kind of ["fail", "demote", "replaced"] as const)
  test("dashboard refuses changes after " + kind, async (t) => {
    const { view, log, api, state } = setup(t);
    const errors = t.mock.method(console, "error", () => {});
    const target = (await view.snapshot()).online[0];
    const prompt = await view.prepare({
      action: "permanent",
      id: target.id,
      online: true,
      session: target.session,
      priority: 50,
      reason: "Support request",
    });
    state[kind] = true;
    await assert.rejects(() => view.confirm(prompt.token, true));
    if (kind === "replaced")
      assert.deepEqual(errors.mock.calls[0].arguments, [
        "R Queue Foundations: change refused",
        1,
        "Account changed",
      ]);
    else assert.equal(errors.mock.callCount(), 0);
    assert.deepEqual(log, kind === "fail" ? [] : ["pending", "failed"]);
    assert.equal(api.inspect(id).rank.priority, kind === "replaced" ? 80 : 0);
  });

test("no change on cancellation, forged token or insufficient grade", async (t) => {
  const { view, api, log, state } = setup(t);
  const prompt = await view.prepare({
    action: "pause",
    minutes: 5,
    reason: "Support request",
  });
  assert.equal(await view.confirm(prompt.token + 1, true), null);
  assert.equal(await view.confirm(prompt.token, false), null);
  assert.equal(await view.confirm(prompt.token, true), null);
  state.grade = 1;
  const snap = await view.snapshot();
  assert.equal(snap.rights.control, false);
  await assert.rejects(
    () => view.prepare({ action: "pause", minutes: 5, reason: "Support" }),
    /permission/,
  );
  assert.equal(api.status().paused, false);
  assert.deepEqual(log, []);
});

test("staff access requires a verified host session and live exports", async (t) => {
  const { view, principal, resources } = setup(t);
  principal.trust = "asserted";
  await assert.rejects(() => view.snapshot(), /verified/);
  principal.trust = "verified";
  resources["r-queue"] = {};
  await assert.rejects(() => view.snapshot(), /unavailable/);
});

test("the dashboard shows waiting players and lets staff pause and resume", async (t) => {
  const { view, queue, log, api } = setup(t);
  for (let i = 0; i < 15; i++)
    void queue.join(
      {
        accountId: i.toString(16).padStart(32, "0"),
        isPending: () => true,
        update: () => {},
        reject: () => {},
      },
      0,
    );
  const snap = await view.snapshot();
  assert.equal(snap.waiting.length, 15);
  assert.equal(snap.totalWaiting, 15);
  assert.match(snap.waiting[0].id, /^0{32}$/);
  const pause = await view.prepare({
    action: "pause",
    minutes: 5,
    reason: "Maintenance",
  });
  assert.equal(await view.confirm(pause.token, true), "Joins paused.");
  assert.equal(api.status().paused, true);
  const resume = await view.prepare({
    action: "resume",
    reason: "Done",
  });
  assert.equal(await view.confirm(resume.token, true), "Joins resumed.");
  assert.deepEqual(log, ["pending", "completed", "pending", "completed"]);
  assert.equal(api.status().paused, false);
  queue.stop();
});

test("unlink leaves other accounts untouched and invalidates the old selection", async (t) => {
  const { view, access, api, log } = setup(t);
  access.redeem(access.code(id), "100000000000000001");
  const revision = api.inspect(id).revision;
  const target = (await view.snapshot()).online[0];
  const prompt = await view.prepare({
    action: "unlink",
    id: target.id,
    online: true,
    session: target.session,
    reason: "Verified request",
  });
  await view.confirm(prompt.token, true);
  assert.equal(api.inspect(id).linked, false);
  assert.deepEqual(log, ["pending", "completed"]);
  access.redeem(access.code(id), "100000000000000002");
  assert.throws(() => api.change({ action: "unlink", id }, revision));
  assert.ok(api.inspect(id).linked);
});

test("a confirmation belongs to the selected account", (t) => {
  const { api } = setup(t);
  assert.throws(
    () =>
      api.change(
        { action: "grant", id, priority: 50, minutes: 1 },
        api.inspect(actor).revision,
      ),
    /Account changed/,
  );
  assert.equal(api.inspect(id).manual, null);
});

test("history pages stay stable across inserts and display UTC epochs", async (t) => {
  const { view, resources } = setup(t);
  const boundaries: number[] = [];
  const ids = Array.from({ length: 13 }, (_, i) => 13 - i);
  Object.assign(resources["hmp-mysql"]!, {
    query: async (sql: string) => {
      assert.match(sql, /UNIX_TIMESTAMP\(recorded\)/);
      assert.doesNotMatch(sql, /OFFSET/);
      const boundary = Number(sql.match(/WHERE id < (\d+)/)?.[1] ?? 0);
      if (boundaries.length === 1) ids.unshift(14);
      boundaries.push(boundary);
      return ids
        .filter((item) => !boundary || item < boundary)
        .slice(0, 13)
        .map((key, i) => ({
          id: String(key),
          actor,
          target: id,
          action: "grant",
          request: JSON.stringify({
            action: "grant",
            priority: 50,
            minutes: 5,
          }),
          reason: "Record " + key,
          outcome: "completed",
          recorded: i === 1 ? null : "1704067200",
        }));
    },
  });
  const first = await view.history(null);
  assert.equal(first.more, true);
  assert.equal(first.rows.length, 12);
  assert.equal(first.rows[0].when, "2024-01-01 00:00 UTC");
  assert.equal(first.rows[1].when, "Time unavailable");
  const second = await view.history(first.rows.at(-1)!.id);
  assert.equal(second.more, false);
  assert.equal(second.rows[0].reason, "Record 1");
  await view.history(null);
  assert.deepEqual(boundaries, [0, 2, 0]);
  for (const cursor of ["0", "-1", "1.5", "1 OR 1", "18446744073709551616"])
    await assert.rejects(database().history(cursor), /cursor/);
});

test("a disconnect during audit insertion cancels a waiting player's grant", async (t) => {
  const { view, queue, state, api, log } = setup(t);
  let pending = true;
  void queue.join(
    {
      accountId: id,
      isPending: () => pending,
      update: () => {},
      reject: () => {},
    },
    0,
  );
  const target = (await view.snapshot()).waiting[0];
  const prompt = await view.prepare({
    action: "grant",
    id: target.id,
    online: false,
    session: target.session,
    priority: 50,
    minutes: 5,
    reason: "Support",
  });
  state.insert = () => {
    pending = false;
    assert.equal(queue.status().waiting, 0);
    assert.equal(queue.list(0).length, 0);
  };
  await assert.rejects(() => view.confirm(prompt.token, true), /Player left/);
  assert.equal(api.inspect(id).manual, null);
  assert.deepEqual(log, ["pending", "failed"]);
  queue.stop();
});

test("completed audit reflects a store change during insertion", async (t) => {
  const { view, state, api, access } = setup(t);
  const target = (await view.snapshot()).online[0];
  const prompt = await view.prepare({
    action: "grant",
    id: target.id,
    online: true,
    session: target.session,
    priority: 50,
    minutes: 5,
    reason: "Support",
  });
  state.insert = () => {
    access.apply({
      source: "store",
      id: "order_97",
      accountId: id,
      priority: 40,
      active: true,
      revision: 1,
      expiresAt: Date.now() + 60000,
    });
  };
  await view.confirm(prompt.token, true);
  assert.equal(JSON.parse(state.snapshot).rank.priority, 40);
  assert.equal(api.inspect(id).rank.priority, 50);
});

test("grade overrides accept a BOM and reject invalid settings", (t) => {
  const { dir } = setup(t);
  const file = join(dir, "grades.json");
  assert.equal(grades(file).grant, 3);
  writeFileSync(file, '\uFEFF{"grant":4}');
  assert.equal(grades(file).grant, 4);
  assert.equal(grades(file).view, 1);
  for (const invalid of [
    "{",
    "null",
    "[]",
    '{"grant":0}',
    '{"unknown":2}',
    '{"view":1.5}',
  ]) {
    writeFileSync(file, invalid);
    assert.throws(() => grades(file));
  }
});

for (const refused of [true, false])
  test(
    "audit update failure after " + (refused ? "refusal" : "application"),
    async (t) => {
      const { view, state, api, access } = setup(t);
      const target = (await view.snapshot()).online[0];
      const prompt = await view.prepare({
        action: "grant",
        id: target.id,
        online: true,
        session: target.session,
        priority: 50,
        minutes: 5,
        reason: "Support",
      });
      state.failUpdate = true;
      state.missing = false;
      state.insert = () => {
        state.missing = refused;
        if (!refused)
          access.apply({
            source: "store",
            id: "order_97",
            accountId: id,
            priority: 40,
            active: true,
            revision: 1,
            expiresAt: Date.now() + 60000,
          });
      };
      const error = t.mock.method(console, "error", () => {});
      await assert.rejects(
        () => view.confirm(prompt.token, true),
        refused ? /Player left/ : /Change applied/,
      );
      assert.equal(api.inspect(id).rank.priority, refused ? 0 : 50);
      assert.equal(error.mock.calls[0].arguments[1], 1);
      assert.equal(error.mock.calls[0].arguments.at(-1), "ECONNRESET");
      if (!refused) {
        const logged = JSON.parse(String(error.mock.calls[0].arguments[2]));
        assert.equal(logged.before.rank.priority, 40);
        assert.equal(logged.after.rank.priority, 50);
      }
    },
  );

for (const roster of ["waiting", "online"] as const)
  test(
    "a same-account reconnect needs a new confirmation in " + roster,
    async (t) => {
      const { view, queue, state, api, log } = setup(t);
      let original = true;
      function connect(first: boolean) {
        void queue.join(
          {
            accountId: id,
            isPending: () => !first || original,
            update: () => {},
            reject: () => {},
          },
          0,
        );
      }
      if (roster === "waiting") connect(true);
      const snap = await view.snapshot();
      const target = roster === "waiting" ? snap.waiting[0] : snap.online[0];
      const prompt = await view.prepare({
        action: "grant",
        id: target.id,
        online: roster === "online",
        session: target.session,
        priority: 50,
        minutes: 5,
        reason: "Support",
      });
      state.insert = () => {
        original = false;
        state.onlineId++;
        if (roster === "waiting") connect(false);
      };
      await assert.rejects(
        () => view.confirm(prompt.token, true),
        /reconnected/,
      );
      if (roster === "waiting") assert.equal(queue.list(0).length, 1);
      assert.equal(api.inspect(id).manual, null);
      assert.deepEqual(log, ["pending", "failed"]);
      queue.stop();
    },
  );

test("an incomplete database export cannot be cached", (t) => {
  const { resources } = setup(t);
  const db = resources["hmp-mysql"];
  resources["hmp-mysql"] = {};
  assert.throws(database, /hmp-mysql unavailable/);
  resources["hmp-mysql"] = db;
  assert.doesNotThrow(database);
});

test("a failed grant logs only the audit ID and filesystem code", async (t) => {
  const { view, access, log } = setup(t);
  const target = (await view.snapshot()).online[0];
  const prompt = await view.prepare({
    action: "grant",
    id: target.id,
    online: true,
    session: target.session,
    priority: 50,
    minutes: 5,
    reason: "Support",
  });
  t.mock.method(access, "manual", () => {
    throw Object.assign(Error("private path"), {
      code: "EACCES",
      sql: "secret",
    });
  });
  const errors = t.mock.method(console, "error", () => {});
  await assert.rejects(
    () => view.confirm(prompt.token, true),
    /Change refused/,
  );
  assert.deepEqual(log, ["pending", "failed"]);
  assert.equal(errors.mock.callCount(), 1);
  assert.deepEqual(errors.mock.calls[0].arguments, [
    "R Queue Foundations: change refused",
    1,
    "EACCES",
  ]);
});

test("queueadmin keeps private database errors out of chat and console", async (t) => {
  const failures = [
    ["PROTOCOL_CONNECTION_LOST", "PROTOCOL_CONNECTION_LOST"],
    ["PROTOCOL_LOST\nPRIVATE", "Unexpected failure"],
    ["private\ncode", "Unexpected failure"],
  ];
  const { resources, principal } = setup(t);
  const events = Object.assign(new EventEmitter(), {
    onClient: (name: string, fn: (...args: unknown[]) => void) =>
      events.on(name, fn),
  }) as EventEmitter;
  Object.assign(globalThis, { Events: events });
  t.after(() => {
    Object.assign(globalThis, { PlayerManager: { getAll: () => [] } });
    events.emit("resourceStop", "r-queue-foundations");
    Reflect.deleteProperty(globalThis, "Events");
    Reflect.deleteProperty(globalThis, "PlayerManager");
  });
  const errors = t.mock.method(console, "error", () => {});
  const chat: string[] = [];
  const sent: { event: string; data: Record<string, unknown> }[] = [];
  const player = {
    id: 1,
    accountId: actor,
    connected: true,
    sendChat: (message: string) => chat.push(message),
    emit: (event: string, raw: string) => {
      sent.push({ event, data: JSON.parse(raw) });
    },
  };
  const fail = (code: string) => {
    throw Object.assign(Error("mysql://name:secret@host"), {
      code,
      sql: "private query",
      sqlMessage: "private reason",
    });
  };
  let first = true;
  let index = 0;
  Object.assign(resources["hmp-mysql"]!, {
    migrate: async () => {
      if (first) {
        first = false;
        fail("ER_TABLEACCESS_DENIED_ERROR");
      }
    },
    prepare: async () => fail("ER_ACCESS_DENIED_ERROR"),
    query: async () => fail(failures[index++][0]),
  });
  require("../src/foundations/main");
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  events.emit("chatCommand", player, "/queueadmin", "queueadmin", []);
  await flush();
  const snap = sent.filter((row) => row.event === "rq:state").at(-1)!.data as {
    online: { id: string; session: string }[];
  };
  events.emit("rq:history", player, { cursor: null });
  await flush();
  events.emit("rq:prepare", player, {
    action: "grant",
    id: snap.online[0].id,
    online: true,
    session: snap.online[0].session,
    priority: 50,
    minutes: 5,
    reason: "Support request",
  });
  await flush();
  const prompt = sent.filter((row) => row.event === "rq:confirm").at(-1)!.data;
  events.emit("rq:confirm", player, { token: prompt.token, ok: true });
  await flush();
  for (let i = 0; i < failures.length; i++) {
    events.emit("rq:history", player, { cursor: null });
    await flush();
  }
  events.emit("rq:close", player);
  principal.trust = "asserted";
  events.emit("chatCommand", player, "/queueadmin", "queueadmin", []);
  await flush();

  assert.deepEqual(
    errors.mock.calls.map((call) => call.arguments),
    [
      "ER_TABLEACCESS_DENIED_ERROR",
      "ER_ACCESS_DENIED_ERROR",
      ...failures.map(([, expected]) => expected),
    ].map((reason) => ["R Queue Foundations: menu unavailable", reason]),
  );
  const inlineErrors = sent
    .filter((row) => row.event === "rq:error")
    .map((row) => String(row.data.text));
  assert.equal(inlineErrors.length, 2 + failures.length);
  assert.match(chat.at(-1)!, /verified/);
  assert.doesNotMatch(
    [...chat, ...inlineErrors].join(" "),
    /private|secret|ER_|PROTOCOL_|mysql:/i,
  );
});

test("only exact pool failure messages are safe to display", () => {
  for (const reason of [
    "Pool is closed.",
    "No connections available.",
    "Queue limit reached.",
  ]) {
    assert.equal(diagnose(new Error(reason)), reason);
    assert.equal(
      diagnose(new Error(reason + " mysql://secret")),
      "Unexpected failure",
    );
  }
});

test("staff can boost and undo a waiting entry with no manual grant", async (t) => {
  const { queue, view, api, log, state } = setup(t);
  waitForSlot(queue);
  const initial = api.inspect(id);
  const row = (await view.snapshot()).waiting[0];
  const boost = await view.prepare({
    action: "boost",
    id: row.id,
    online: false,
    session: row.session,
    reason: "Waiting test",
  });
  assert.equal(await view.confirm(boost.token, true), "Boosted for this join.");
  assert.equal(api.list()[0].lane, "boosted");
  assert.equal(api.inspect(id).manual, null);
  assert.equal(JSON.parse(state.snapshot).selection.boosted, false);

  const row2 = (await view.snapshot()).waiting[0];
  assert.equal(row2.boosted, true);
  const unboost = await view.prepare({
    action: "unboost",
    id: row2.id,
    online: false,
    session: row2.session,
    reason: "Undo test",
  });
  assert.equal(await view.confirm(unboost.token, true), "Boost removed.");
  assert.equal(api.list()[0].lane, "standard");
  assert.equal(JSON.parse(state.snapshot).selection.boosted, true);
  assert.deepEqual(log, ["pending", "completed", "pending", "completed"]);
  assert.throws(() =>
    api.change({ action: "boost", id, entry: 1 }, initial.revision),
  );
  queue.stop();
});

test("boost permission and confirmation are required, and online players cannot be boosted", async (t) => {
  const { queue, view, state, log, api } = setup(t);
  waitForSlot(queue);
  state.grade = 1;
  const low = await view.snapshot();
  assert.equal(low.rights.boost, false);
  await assert.rejects(
    () =>
      view.prepare({
        action: "boost",
        id: low.waiting[0].id,
        online: false,
        session: low.waiting[0].session,
        reason: "Nope",
      }),
    /permission/,
  );
  state.grade = 3;
  const high = await view.snapshot();
  assert.equal(high.rights.boost, true);
  const prompt = await view.prepare({
    action: "boost",
    id: high.waiting[0].id,
    online: false,
    session: high.waiting[0].session,
    reason: "Cancel me",
  });
  assert.equal(await view.confirm(prompt.token, false), null);
  await assert.rejects(
    () =>
      view.prepare({
        action: "boost",
        id: high.online[0].id,
        online: true,
        session: high.online[0].session,
        reason: "Online",
      }),
    /Queue entry changed/,
  );
  assert.deepEqual(log, []);
  assert.equal(api.inspect(id).selection?.boosted, false);
  queue.stop();
});

test("a replacement ticket cannot inherit a boost or a pending confirmation", async (t) => {
  const { queue, view, state, log, api } = setup(t);
  let disconnect = waitForSlot(queue);
  const row = (await view.snapshot()).waiting[0];
  const prompt = await view.prepare({
    action: "boost",
    id: row.id,
    online: false,
    session: row.session,
    reason: "Boost",
  });
  state.insert = () => {
    disconnect();
    disconnect = waitForSlot(queue);
  };
  await assert.rejects(() => view.confirm(prompt.token, true), /reconnected/);
  assert.deepEqual(log, ["pending", "failed"]);
  assert.equal(api.list()[0].lane, "standard");
  assert.throws(() =>
    api.change({ action: "boost", id, entry: 1 }, api.inspect(id).revision),
  );
  const current = api.inspect(id);
  api.change(
    { action: "boost", id, entry: current.selection!.entry },
    current.revision,
  );
  state.insert();
  assert.equal(api.list()[0].lane, "standard");
  queue.stop();
});

test("boost grade inherits the configured grant grade unless explicitly set", (t) => {
  const { dir } = setup(t);
  const path = join(dir, "grades.json");
  writeFileSync(path, '{"grant":5}');
  assert.equal(grades(path).boost, 5);
  writeFileSync(path, '{"grant":5,"boost":2}');
  assert.equal(grades(path).boost, 2);
});

test("screens emit only to connected players", () => {
  const sent: [string, unknown][] = [];
  const raw = {
    id: 7,
    connected: true,
    emit: (event: string, data: string) => sent.push([event, JSON.parse(data)]),
  };
  const player = raw as unknown as Player;
  const port = screens();
  port.error(player, "Missing reason");
  port.notify(player, "Done");
  port.close(player);
  assert.deepEqual(sent, [
    ["rq:error", { text: "Missing reason" }],
    ["rq:notify", { text: "Done" }],
    ["rq:close", {}],
  ]);
  raw.connected = false;
  port.notify(player, "Ignored");
  assert.equal(sent.length, 3);
});

test("staff access falls back to Foundations 0.13 groups.has and fails closed without either", async (t) => {
  const { view, resources, state } = setup(t);
  const coreApi = resources["hmp-core"] as { groups: Record<string, unknown> };
  coreApi.groups = {
    has: async (_: unknown, key: string, minimumGrade = 0) =>
      key === "admin" && state.grade >= minimumGrade,
  };
  const snap = await view.snapshot();
  assert.equal(snap.rights.control, true);
  state.grade = 1;
  const low = await view.snapshot();
  assert.equal(low.rights.control, false);
  await assert.rejects(
    () => view.prepare({ action: "pause", minutes: 5, reason: "Support" }),
    /permission/,
  );
  coreApi.groups = {};
  await assert.rejects(() => view.snapshot(), /permission/);
});
