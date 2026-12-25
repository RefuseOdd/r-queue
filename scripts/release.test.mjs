import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import JSZip from "jszip";
import {
  pack,
  filename,
  checksum,
  presets,
  addonFile,
  packAddon,
  pages,
} from "./release.mjs";

const bytes = readFileSync("release/" + filename);
const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
const files = [
  "package.json",
  "dist/server.js",
  "LICENSE",
  "THIRD-PARTY.txt",
  "README.md",
  "docs/operations.md",
  "docs/foundations.md",
  "CHANGELOG.md",
  ...presets.map((id) => "presets/" + id + ".json"),
].map((path) => "r-queue/" + path);
assert.deepEqual(Object.keys(zip.files).sort(), files.sort());
test("the release is reproducible and includes dependency notices", async () => {
  assert.equal(
    readFileSync("release/SHA256SUMS.txt", "utf8"),
    checksum(bytes) +
      "  " +
      filename +
      "\n" +
      checksum(readFileSync("release/" + addonFile)) +
      "  " +
      addonFile +
      "\n",
  );
  assert.equal(checksum(await pack()), checksum(bytes));
  const notices = await zip.file("r-queue/THIRD-PARTY.txt").async("string");
  for (const name of [
    "discord.js",
    "@sapphire/snowflake",
    "@sapphire/async-queue",
    "zod",
    "undici",
  ])
    assert.ok(notices.includes(name + " "));
  const manifest = JSON.parse(
    await zip.file("r-queue/package.json").async("string"),
  );
  assert.equal(manifest.license, "MIT");
  assert.deepEqual(manifest.mafiahub.serverScripts, ["dist/server.js"]);
  assert.equal(manifest.devDependencies, undefined);
});
async function install(dir) {
  for (const path of files) {
    const file = join(dir, "resources", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, await zip.file(path).async("nodebuffer"));
  }
}
function boot(dir, capacity) {
  writeFileSync(
    join(dir, "server.json"),
    JSON.stringify({
      maxplayers: capacity,
      "pending-connections": capacity + 258,
    }),
  );
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
 const events=global.Events=new (require("node:events").EventEmitter)();
 global.PlayerManager={getAll:()=>[]};
 global.Exports={register:()=>{}};
 require("./resources/r-queue/dist/server.js");
 events.emit("consoleCommand","rqueue",["doctor"]);
 events.emit("resourceStop","r-queue");
 `,
    ],
    {
      cwd: dir,
      env: { SystemRoot: process.env.SystemRoot || "", PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 10000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout + result.stderr;
}
test("a fresh installation starts without npm and preserves owner data on replacement", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rq-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await install(dir);
  assert.match(boot(dir, 2), /OK capacity 2/);
  const config = join(dir, "data/r-queue/config.json");
  const data = join(dir, "data/r-queue/access.json");
  const original = readFileSync(config);
  const saved = JSON.stringify({ links: {}, grants: [] });
  writeFileSync(data, saved);
  await install(dir);
  assert.match(boot(dir, 100), /OK capacity 100/);
  assert.deepEqual(readFileSync(config), original);
  assert.equal(readFileSync(data, "utf8"), saved);
  assert.ok(!existsSync(join(dir, "node_modules")));
});
for (const preset of presets)
  test("packaged preset " + preset + " validates before use", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "rq-preset-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    await install(dir);
    const data = join(dir, "data/r-queue");
    mkdirSync(data, { recursive: true });
    const config = join(data, "config.json");
    const template = readFileSync(
      join(dir, "resources/r-queue/presets/" + preset + ".json"),
      "utf8",
    );
    writeFileSync(config, template);
    if (preset !== "public") assert.match(boot(dir, 2), /CLOSED.*discord/);
    writeFileSync(
      config,
      template
        .replaceAll("REPLACE_GUILD_ID", "100000000000000001")
        .replace(/REPLACE_\w*ROLE_ID/g, "100000000000000002"),
    );
    for (const capacity of [2, 100]) {
      const log = boot(dir, capacity);
      assert.match(log, new RegExp("OK capacity " + capacity));
      const policy = {
        members: "guild member",
        "role-restricted": "role restricted",
        public: "public",
        supporters: "public",
      }[preset];
      assert.ok(log.includes("access " + policy));
      if (preset !== "public")
        assert.match(log, /FAIL Set R_QUEUE_DISCORD_TOKEN/);
    }
  });
test("Foundations ships separately with its own screens", async (t) => {
  const bytes = readFileSync("release/" + addonFile);
  assert.equal(checksum(await packAddon()), checksum(bytes));
  const addon = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const root = "r-queue-foundations/";
  assert.deepEqual(
    Object.keys(addon.files).sort(),
    [
      "LICENSE",
      "README.md",
      "dist/client.js",
      "dist/server.js",
      "package.json",
      ...pages.map((file) => "ui/" + file),
    ]
      .map((file) => root + file)
      .sort(),
  );
  const manifest = JSON.parse(
    await addon.file(root + "package.json").async("string"),
  );
  assert.equal(manifest.name, "r-queue-foundations");
  assert.equal(
    manifest.version,
    JSON.parse(await zip.file("r-queue/package.json").async("string")).version,
  );
  assert.deepEqual(manifest.mafiahub.serverScripts, ["dist/server.js"]);
  assert.deepEqual(manifest.mafiahub.clientScripts, ["dist/client.js"]);
  for (const file of manifest.mafiahub.files)
    assert.ok(addon.file(root + file), file);
  assert.deepEqual(
    manifest.mafiahub.resourceDependencies.map((d) => d.name),
    ["r-queue", "hmp-core", "hmp-admin", "hmp-mysql"],
  );
  const dir = mkdtempSync(join(tmpdir(), "rq-addon-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "server.js"),
    await addon.file(root + "dist/server.js").async("nodebuffer"),
  );
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      'global.Events=new (require("node:events").EventEmitter)();Events.onClient=Events.on;global.PlayerManager={getAll:()=>[]};require("./server.js"); Events.emit("resourceStop","r-queue-foundations")',
    ],
    { cwd: dir, encoding: "utf8", timeout: 10000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /queueadmin/);
});
