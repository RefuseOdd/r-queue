import { diagnose } from "../src/foundations/diagnostics";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { staff, grades } from "../src/foundations/staff";
import { panel, ticketWarning } from "../src/foundations/menu";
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
function setup(t: TestContext, answers: (string | null)[]) {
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
    confirm: true,
    missing: false,
    onlineId: 2,
    insert: () => {},
    failUpdate: false,
    snapshot: "",
  };
  const log: string[] = [];
  const menus: string[][] = [];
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
    "hmp-ui": {
      context: async (_: unknown, menu: { options: { id: string }[] }) => {
        menus.push(menu.options.map((o) => o.id));
        return answers.shift() ?? null;
      },
      input: async () => ({
        reason: "Support request",
        priority: 50,
        minutes: 5,
      }),
      alert: async () => (state.confirm ? "confirm" : "cancel"),
      notify: () => {},
    },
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
  const open = panel(player, user, database());
  return {
    open,
    api,
    queue,
    log,
    menus,
    state,
    principal,
    access,
    resources,
    dir,
  };
}
test("verified staff can grant and revoke through a logged menu action", async (t) => {
  const { open, log, api } = setup(t, [
    "online",
    "row0",
    "grant",
    "row0",
    "revoke",
    null,
    null,
  ]);
  await open();
  assert.deepEqual(log, ["pending", "completed", "pending", "completed"]);
  assert.equal(api.inspect(id).manual?.active, false);
  assert.match(ticketWarning(), /15 minutes/);
});
for (const kind of ["fail", "demote", "replaced"] as const)
  test("menu refuses changes after " + kind, async (t) => {
    const { open, log, api, state } = setup(t, ["online", "row0", "permanent"]);
    const errors = t.mock.method(console, "error", () => {});
    state[kind] = true;
    await assert.rejects(open);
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
test("no change on cancellation or forged choice", async (t) => {
  const { open, api, log, state, menus } = setup(t, ["pause", null, "pause"]);
  state.confirm = false;
  await open();
  state.grade = 1;
  await open();
  assert.equal(menus.at(-1)?.includes("pause"), false);
  assert.equal(api.status().paused, false);
  assert.deepEqual(log, []);
});
test("staff access requires a verified host session and live exports", async (t) => {
  const { open, principal, resources, menus } = setup(t, []);
  principal.trust = "asserted";
  await assert.rejects(open, /verified/);
  principal.trust = "verified";
  resources["r-queue"] = {};
  await assert.rejects(open, /unavailable/);
  assert.equal(menus.length, 0);
});
test("the list splits waiting players into pages and lets staff pause and resume", async (t) => {
  const { open, queue, menus, log, api } = setup(t, [
    "waiting",
    "next",
    null,
    "pause",
    "resume",
    null,
  ]);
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
  await open();
  assert.ok(menus[1].includes("next"));
  assert.ok(menus[2].includes("prev"));
  assert.equal(menus[2].filter((v) => v.startsWith("row")).length, 3);
  assert.deepEqual(log, ["pending", "completed", "pending", "completed"]);
  assert.equal(api.status().paused, false);
  queue.stop();
});
test("unlink leaves other accounts untouched and invalidates the old selection", async (t) => {
  const { open, access, api, log } = setup(t, [
    "online",
    "row0",
    "unlink",
    null,
    null,
  ]);
  access.redeem(access.code(id), "100000000000000001");
  const revision = api.inspect(id).revision;
  await open();
  assert.equal(api.inspect(id).linked, false);
  assert.deepEqual(log, ["pending", "completed"]);
  access.redeem(access.code(id), "100000000000000002");
  assert.throws(() => api.change({ action: "unlink", id }, revision));
  assert.ok(api.inspect(id).linked);
});

test("a confirmation belongs to the selected account", (t) => {
  const { api } = setup(t, []);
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
  const { open, resources, menus } = setup(t, [
    "history",
    "next",
    "log0",
    "prev",
    "back",
    null,
  ]);
  const boundaries: number[] = [];
  const ids = Array.from({ length: 13 }, (_, i) => 13 - i);
  const titles: string[] = [];
  const details: string[] = [];
  const ui = resources["hmp-ui"] as {
    context: (
      player: unknown,
      menu: { options: { title: string }[] },
    ) => Promise<unknown>;
  };
  const context = ui.context;
  Object.assign(ui, {
    context: (p: unknown, m: Parameters<typeof context>[1]) => {
      titles.push(...m.options.map((o) => o.title));
      return context(p, m);
    },
    alert: async (_: unknown, d: { content: string }) =>
      details.push(d.content),
  });
  Object.assign(resources["hmp-mysql"]!, {
    query: async (sql: string) => {
      assert.match(sql, /UNIX_TIMESTAMP\(recorded\)/);
      assert.doesNotMatch(sql, /OFFSET/);
      const boundary = Number(sql.match(/WHERE id < (\d+)/)?.[1] ?? 0);
      if (boundaries.length === 1) ids.unshift(14);
      boundaries.push(boundary);
      return ids
        .filter((id) => !boundary || id < boundary)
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
  await open();
  assert.deepEqual(boundaries, [0, 2, 2, 0]);
  assert.ok(menus[1].includes("next"));
  assert.ok(menus[2].includes("prev"));
  assert.ok(titles.some((title) => title.includes("2024-01-01T00:00:00.000Z")));
  assert.ok(titles.some((title) => title.includes("Time unavailable")));
  assert.match(details[0], /Record 1$/);
  for (const cursor of ["0", "-1", "1.5", "1 OR 1", "18446744073709551616"])
    await assert.rejects(database().history(cursor), /cursor/);
});
test("a disconnect during audit insertion cancels a waiting player's grant", async (t) => {
  const { open, queue, state, api, log } = setup(t, [
    "waiting",
    "row0",
    "grant",
  ]);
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
  state.insert = () => {
    pending = false;
    assert.equal(queue.status().waiting, 0);
    assert.equal(queue.list(0).length, 0);
  };
  await assert.rejects(open, /Player left/);
  assert.equal(api.inspect(id).manual, null);
  assert.deepEqual(log, ["pending", "failed"]);
  queue.stop();
});
test("completed audit reflects a store change during insertion", async (t) => {
  const { open, state, api, access } = setup(t, [
    "online",
    "row0",
    "grant",
    null,
    null,
  ]);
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
  await open();
  assert.equal(JSON.parse(state.snapshot).rank.priority, 40);
  assert.equal(api.inspect(id).rank.priority, 50);
});
test("grade overrides accept a BOM and reject invalid settings", (t) => {
  const { dir } = setup(t, []);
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
      const { open, state, api, access } = setup(t, [
        "online",
        "row0",
        "grant",
      ]);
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
      await assert.rejects(open, refused ? /Player left/ : /Change applied/);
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
for (const roster of ["waiting", "online"])
  test(
    "a same-account reconnect needs a new confirmation in " + roster,
    async (t) => {
      const { open, queue, state, api, log } = setup(t, [
        roster,
        "row0",
        "grant",
      ]);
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
      state.insert = () => {
        original = false;
        state.onlineId++;
        if (roster === "waiting") connect(false);
      };
      await assert.rejects(open, /reconnected/);
      if (roster === "waiting") assert.equal(queue.list(0).length, 1);
      assert.equal(api.inspect(id).manual, null);
      assert.deepEqual(log, ["pending", "failed"]);
      queue.stop();
    },
  );
test("an incomplete database export cannot be cached", (t) => {
  const { resources } = setup(t, []);
  const db = resources["hmp-mysql"];
  resources["hmp-mysql"] = {};
  assert.throws(database, /hmp-mysql unavailable/);
  resources["hmp-mysql"] = db;
  assert.doesNotThrow(database);
});
test("a failed grant logs only the audit ID and filesystem code", async (t) => {
  const { open, access, log } = setup(t, ["online", "row0", "grant"]);
  t.mock.method(access, "manual", () => {
    throw Object.assign(Error("private path"), {
      code: "EACCES",
      sql: "secret",
    });
  });
  const errors = t.mock.method(console, "error", () => {});
  await assert.rejects(open, /Change refused/);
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
  const { resources, principal } = setup(t, [
    "history",
    "online",
    "row0",
    "grant",
    ...failures.map(() => "history"),
  ]);
  const events = new EventEmitter();
  Object.assign(globalThis, { Events: events });
  t.after(() => {
    events.emit("resourceStop", "r-queue-foundations");
    Reflect.deleteProperty(globalThis, "Events");
  });
  const errors = t.mock.method(console, "error", () => {});
  const chat: string[] = [];
  const player = {
    id: 1,
    accountId: actor,
    sendChat: (message: string) => chat.push(message),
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
  async function command() {
    events.emit("chatCommand", player, "/queueadmin", "queueadmin", []);
    await new Promise((resolve) => setImmediate(resolve));
  }
  await command();
  await command();
  for (let i = 0; i < failures.length; i++) await command();
  principal.trust = "asserted";
  await command();
  assert.deepEqual(
    errors.mock.calls.map((call) => call.arguments),
    [
      "ER_TABLEACCESS_DENIED_ERROR",
      "ER_ACCESS_DENIED_ERROR",
      ...failures.map(([, expected]) => expected),
    ].map((reason) => ["R Queue Foundations: menu unavailable", reason]),
  );
  assert.equal(chat.length, 3 + failures.length);
  assert.match(chat[chat.length - 1], /verified/);
  assert.doesNotMatch(chat.join(" "), /private|secret|ER_|PROTOCOL_|mysql:/i);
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
test("staff can boost and undo a waiting entry with no manual grant", async (t) => {
  const answers: (string | null)[] = ["waiting", "row0", "boost", null, null];
  const { queue, open, api, log, state } = setup(t, answers);
  waitForSlot(queue);
  const initial = api.inspect(id);
  await open();
  assert.equal(api.list()[0].lane, "boosted");
  assert.equal(api.inspect(id).manual, null);
  assert.equal(JSON.parse(state.snapshot).selection.boosted, false);
  answers.push("waiting", "row0", "unboost", null, null);
  await open();
  assert.equal(api.list()[0].lane, "standard");
  assert.equal(JSON.parse(state.snapshot).selection.boosted, true);
  assert.deepEqual(log, ["pending", "completed", "pending", "completed"]);
  assert.throws(() =>
    api.change({ action: "boost", id, entry: 1 }, initial.revision),
  );
  queue.stop();
});
test("boost permission and confirmation are required, and online players have no boost button", async (t) => {
  const answers: (string | null)[] = ["waiting", "row0", "boost", null, null];
  const { queue, open, state, log, menus, api } = setup(t, answers);
  waitForSlot(queue);
  state.grade = 1;
  await open();
  assert.ok(!menus[2].includes("boost"));
  menus.length = 0;
  state.grade = 3;
  state.confirm = false;
  answers.push("waiting", "row0", "boost", null, null);
  await open();
  assert.ok(menus[2].includes("boost"));
  menus.length = 0;
  answers.push("online", "row0", "boost", null, null);
  await open();
  assert.ok(!menus[2].includes("boost"));
  assert.deepEqual(log, []);
  assert.equal(api.inspect(id).selection?.boosted, false);
  queue.stop();
});
test("a replacement ticket cannot inherit a boost or a pending confirmation", async (t) => {
  const { queue, open, state, log, api } = setup(t, [
    "waiting",
    "row0",
    "boost",
  ]);
  let disconnect = waitForSlot(queue);
  state.insert = () => {
    disconnect();
    disconnect = waitForSlot(queue);
  };
  await assert.rejects(open, /reconnected/);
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
  const { dir } = setup(t, []);
  const path = join(dir, "grades.json");
  writeFileSync(path, '{"grant":5}');
  assert.equal(grades(path).boost, 5);
  writeFileSync(path, '{"grant":5,"boost":2}');
  assert.equal(grades(path).boost, 2);
});
