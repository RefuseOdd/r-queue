import type { Change } from "../control";

type Database = {
  migrate(name: string, steps: unknown[]): Promise<unknown>;
  query<T>(sql: string): Promise<T>;
  prepare<T>(sql: string, params: unknown[]): Promise<T>;
};
export type RecordRow = {
  id: string;
  actor: string;
  target: string | null;
  action: string;
  reason: string;
  request: string;
  outcome: string;
  recorded: string | number | null;
};
export function audit(db: Database) {
  let ready: Promise<unknown> | undefined;
  async function setup() {
    ready ??= db
      .migrate("r-queue-foundations", [
        {
          version: 1,
          name: "Queue actions",
          statements: [
            "CREATE TABLE IF NOT EXISTS r_queue_admin_audit (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, actor CHAR(32) NOT NULL, target CHAR(32), action VARCHAR(16) NOT NULL, reason VARCHAR(160) NOT NULL, request TEXT NOT NULL, before_state TEXT NOT NULL, after_state TEXT, outcome VARCHAR(12) NOT NULL, recorded TIMESTAMP DEFAULT CURRENT_TIMESTAMP) CHARACTER SET utf8mb4",
          ],
        },
      ])
      .catch((error) => {
        ready = undefined;
        throw error;
      });
    await ready;
  }
  async function history(cursor?: string) {
    if (
      cursor !== undefined &&
      (typeof cursor !== "string" ||
        !/^[1-9][0-9]{0,19}$/.test(cursor) ||
        BigInt(cursor) > 18446744073709551615n)
    )
      throw Error("Invalid history cursor");
    const boundary = cursor === undefined ? "" : " WHERE id < " + cursor;
    await setup();
    return db.query<RecordRow[]>(
      "SELECT CAST(id AS CHAR) AS id, actor, target, action, reason, request, outcome, UNIX_TIMESTAMP(recorded) AS recorded FROM r_queue_admin_audit" +
        boundary +
        " ORDER BY r_queue_admin_audit.id DESC LIMIT 13",
    );
  }
  async function begin(
    actor: string,
    change: Change,
    reason: string,
    before: unknown,
  ) {
    await setup();
    const row = await db.prepare<{ insertId: string | number }>(
      "INSERT INTO r_queue_admin_audit (actor,target,action,reason,request,before_state,outcome) VALUES (?,?,?,?,?,?,'pending')",
      [
        actor,
        "id" in change ? change.id : null,
        change.action,
        reason,
        JSON.stringify(change),
        JSON.stringify(before),
      ],
    );
    if (!/^[1-9][0-9]*$/.test(String(row.insertId))) throw Error("No audit ID");
    return row.insertId;
  }
  async function finish(
    id: number | string,
    after?: unknown,
    before?: unknown,
  ) {
    const row = await db.prepare<{ affectedRows: number }>(
      "UPDATE r_queue_admin_audit SET outcome=?,after_state=?,before_state=COALESCE(?,before_state) WHERE id=? AND outcome='pending'",
      [
        after === undefined ? "failed" : "completed",
        after === undefined ? null : JSON.stringify(after),
        before === undefined ? null : JSON.stringify(before),
        id,
      ],
    );
    if (row.affectedRows !== 1) throw Error("Missing audit record");
  }
  return { history, begin, finish };
}
export function database() {
  const db = Imports.get("hmp-mysql") as Database;
  if (
    !db ||
    typeof db.migrate !== "function" ||
    typeof db.prepare !== "function" ||
    typeof db.query !== "function"
  )
    throw Error("hmp-mysql unavailable");
  return audit(db);
}
