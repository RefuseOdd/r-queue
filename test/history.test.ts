import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { audit } from "../src/foundations/audit";

test("history orders numeric IDs across pages while new actions arrive", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.function("UNIX_TIMESTAMP", (_recorded) => 1704067200);
  db.exec(
    "CREATE TABLE r_queue_admin_audit (id INTEGER PRIMARY KEY, actor, target, action, reason, request, outcome, recorded)",
  );
  const insert = db.prepare("INSERT INTO r_queue_admin_audit (id) VALUES (?)");
  for (let id = 1; id <= 150; id++) insert.run(id);
  const log = audit({
    async migrate() {},
    async query<T>(sql: string) {
      return db.prepare(sql).all() as T;
    },
    async prepare() {
      throw Error("Unexpected write");
    },
  });
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 13; page++) {
    const rows = await log.history(cursor);
    if (page === 0) insert.run(151);
    const visible = rows.slice(0, 12);
    assert.equal(visible[0]?.id, String(150 - page * 12));
    seen.push(...visible.map((row) => row.id));
    if (rows.length <= 12) break;
    cursor = visible[11].id;
  }
  assert.deepEqual(
    seen,
    Array.from({ length: 150 }, (_, i) => String(150 - i)),
  );
  assert.equal((await log.history())[0].id, "151");
});
