const { join, resolve } = require("node:path");
const { mkdtempSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const root = resolve(process.argv[2], "resources");
const { createUiService } = require(join(root, "hmp-ui/server/ui.ts"));
const { createPermissions } = require(
  join(root, "hmp-admin/server/permissions.ts"),
);
const ui = createUiService({ logger: console });
const answers = [
  "waiting",
  "row0",
  "boost",
  { reason: "Waiting test" },
  "confirm",
  "row0",
  "unboost",
  { reason: "Undo test" },
  "confirm",
  null,
  "history",
  "log0",
  "confirm",
  "back",
  "online",
  "row1",
  "grant",
  { priority: 50, minutes: 30, reason: "demo" },
  "confirm",
  null,
  "pause",
  { minutes: 1, reason: "demo" },
  "confirm",
  "resume",
  { reason: "demo" },
  "confirm",
  null,
];
const player = {
  id: 1,
  accountId: "ab".repeat(16),
  nickname: "Staff",
  sendChat: console.error,
  emit(event, raw) {
    if (event !== "hmp-ui:request") return;
    const { id, payload } = JSON.parse(raw);
    console.log(payload.title);
    assert.ok(answers.length);
    const result = answers.shift();
    queueMicrotask(() => assert.ok(ui.onResponse(player, { id, result })));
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
  "hmp-ui": ui,
  "hmp-admin": { permissions },
  "hmp-mysql": db,
};
global.Events = new EventEmitter();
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
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(answers, []);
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
