const { join, resolve } = require("node:path");
const { mkdtempSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const root = resolve(process.argv[2], "resources");
const { createPermissions } = require(
  join(root, "hmp-admin/server/permissions.ts"),
);
const emitted = [];
const player = {
  id: 1,
  accountId: "ab".repeat(16),
  nickname: "Staff",
  connected: true,
  sendChat: console.error,
  emit(event, raw) {
    emitted.push({ event, data: JSON.parse(raw) });
  },
};
const target = { id: 2, accountId: "cd".repeat(16), nickname: "Player" };
const core = {
  sessions: {
    get: () => ({
      principal: {
        trust: "verified",
        provider: "host-account",
        subject: player.accountId,
      },
      connectedAt: "start",
    }),
  },
  groups: {
    effective: async () => [{ key: "admin", grade: 3 }],
    staff: async () => true,
  },
  tickets: { required: () => false, list: () => [] },
};
const permissions = createPermissions({
  core,
  config: {
    requireVerifiedIdentity: true,
    roleRules: [
      { group: "admin", minimumGrade: 1, capabilities: ["admin.view"] },
    ],
  },
});
const outcomes = [];
const db = {
  migrate: async () => {},
  query: async () => [
    {
      id: "1",
      actor: player.accountId,
      target: null,
      action: "pause",
      request: JSON.stringify({ action: "pause", minutes: 1 }),
      reason: "Test",
      outcome: "completed",
      recorded: "1704067200",
    },
  ],
  prepare: async (sql, params) => {
    if (sql.startsWith("INSERT")) return { insertId: outcomes.length + 1 };
    outcomes.push(params[0]);
    return { affectedRows: 1 };
  },
};
const queue = {};
const resources = {
  "r-queue": queue,
  "hmp-core": core,
  "hmp-admin": { permissions },
  "hmp-mysql": db,
};
global.Events = new EventEmitter();
Events.onClient = Events.on;
global.PlayerManager = { getAll: () => [player, target] };
global.Exports = { register: (name, value) => (queue[name] = value) };
global.Imports = { get: (name) => resources[name] };
const cwd = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "rq-foundations-test-"));
process.chdir(dir);
writeFileSync(
  "server.json",
  JSON.stringify({ maxplayers: 2, "pending-connections": 260 }),
);
const flush = () => new Promise((resolve) => setImmediate(resolve));
const last = (name) => emitted.findLast((row) => row.event === name)?.data;

async function act(payload) {
  Events.emit("rq:prepare", player, payload);
  await flush();
  const prompt = last("rq:confirm");
  assert.ok(prompt && prompt.token);
  Events.emit("rq:confirm", player, { token: prompt.token, ok: true });
  await flush();
}

async function test() {
  try {
    require("../dist/server.js");
    require("../dist/foundations.js");
    Events.emit("playerConnecting", {
      accountId: "ef".repeat(16),
      nickname: "Waiting",
      isPending: () => true,
      update: () => {},
      reject: () => {},
    });
    Events.emit("chatCommand", player, "/queueadmin", "queueadmin", []);
    await flush();
    const initial = last("rq:state");
    assert.equal(initial.waiting.length, 1);
    assert.equal(initial.online.length, 2);
    await act({
      action: "boost",
      id: initial.waiting[0].id,
      online: false,
      session: initial.waiting[0].session,
      reason: "Waiting test",
    });
    await act({
      action: "unboost",
      id: initial.waiting[0].id,
      online: false,
      session: initial.waiting[0].session,
      reason: "Undo test",
    });
    Events.emit("rq:history", player, { cursor: null });
    await flush();
    assert.equal(last("rq:history").rows.length, 1);
    const onlineTarget = initial.online.find(
      (row) => row.id === target.accountId,
    );
    await act({
      action: "grant",
      id: onlineTarget.id,
      online: true,
      session: onlineTarget.session,
      priority: 50,
      minutes: 30,
      reason: "demo",
    });
    await act({ action: "pause", minutes: 1, reason: "demo" });
    await act({ action: "resume", reason: "demo" });
    Events.emit("rq:close", player);
    assert.equal(queue.control.inspect(target.accountId).manual.priority, 50);
    assert.equal(queue.control.status().paused, false);
    assert.deepEqual(outcomes, Array(5).fill("completed"));
    assert.equal(queue.control.list()[0].lane, "standard");
  } finally {
    for (const name of ["r-queue-foundations", "r-queue"])
      Events.emit("resourceStop", name);
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
}
test().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
