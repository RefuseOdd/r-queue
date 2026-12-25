import { randomUUID } from "node:crypto";
import { account, type Access } from "./access";
import type { Queue } from "./queue";
import type { Config } from "./config";
import { elapsed } from "./startup";

export type Change =
  | { action: "pause"; minutes: number }
  | { action: "resume" }
  | { action: "grant"; id: string; priority: number; minutes: number | null }
  | { action: "boost" | "unboost"; id: string; entry: number }
  | { action: "revoke" | "unlink"; id: string };

export function controls(
  queue: Queue,
  access: Access,
  config: Config,
  diagnostics: () => string[],
  log: (event: string, details?: Record<string, unknown>) => void,
) {
  const instance = randomUUID();
  let stopped = false;
  let deadline: number | null = null;
  let revision = 0;
  function check() {
    if (stopped) throw Error("Queue stopped");
  }
  function pause(minutes: number | null) {
    check();
    const paused = minutes !== 0;
    const until = minutes ? elapsed() + minutes * 60000 : null;
    if (queue.paused === paused && deadline === until) return;
    queue.paused = paused;
    deadline = until;
    revision++;
    log(paused ? "pause" : "resume", minutes ? { minutes } : {});
  }
  function tick() {
    if (deadline !== null && elapsed() >= deadline) pause(0);
  }
  function status() {
    check();
    return {
      ...queue.status(),
      revision: instance + ":" + revision,
      remaining:
        deadline === null
          ? null
          : Math.max(0, Math.ceil((deadline - elapsed()) / 1000)),
    };
  }
  function inspect(raw: string) {
    check();
    const details = access.inspect(account.parse(raw));
    const selection = queue.selection(details.id);
    return {
      ...details,
      selection,
      revision: [
        instance,
        details.id,
        details.manual?.revision ?? 0,
        details.linkRevision,
        selection?.entry,
        selection?.revision,
      ].join(":"),
    };
  }
  function edit(change: Extract<Change, { id: string }>) {
    check();
    const id = account.parse(change.id);
    const short = id.slice(-8);
    switch (change.action) {
      case "boost":
      case "unboost":
        if (!queue.boost(id, change.entry, change.action === "boost"))
          return false;
        log(change.action, { account: short, entry: change.entry });
        break;
      case "grant": {
        const { priority, minutes } = change;
        const expiry = minutes === null ? null : Date.now() + minutes * 60000;
        if (
          !Number.isInteger(priority) ||
          priority < 1 ||
          priority > 100 ||
          (minutes !== null &&
            (!Number.isSafeInteger(minutes) || minutes < 1)) ||
          (expiry !== null &&
            (!Number.isSafeInteger(expiry) || expiry > 8640000000000000))
        )
          throw Error("Invalid grant");
        access.manual(id, priority, expiry);
        log("grant", { source: "manual", account: short, priority, minutes });
        break;
      }
      case "revoke":
        if (access.manual(id, 0, null) === "unchanged") return false;
        log("revoke", { source: "manual", account: short });
        break;
      case "unlink":
        if (!access.linked(id)) return false;
        access.unlink(id);
        log("unlink", { account: short });
        break;
      default:
        throw Error("Unknown action");
    }
    return true;
  }
  function change(input: Change, expected: string) {
    check();
    if (input.action === "pause" || input.action === "resume") {
      if (
        status().revision !== expected ||
        queue.paused !== (input.action === "resume")
      )
        throw Error("Pause state changed");
      if (
        input.action === "pause" &&
        (!Number.isInteger(input.minutes) ||
          input.minutes < 1 ||
          input.minutes > 60)
      )
        throw Error("Pause for 1 to 60 minutes");
      pause(input.action === "resume" ? 0 : input.minutes);
      return status();
    }
    if (inspect(input.id).revision !== expected || !edit(input))
      throw Error("Account changed");
    return inspect(input.id);
  }
  const api = Object.freeze({
    version: 1,
    status,
    inspect,
    change,
    list: () => {
      check();
      return queue.roster(elapsed());
    },
    doctor: () => {
      check();
      return diagnostics();
    },
    settings: () => {
      check();
      const { discord, ...settings } = config;
      return { ...settings, discord: !!discord };
    },
  });
  return {
    api,
    check,
    pause,
    edit,
    tick,
    stop: () => {
      stopped = true;
    },
  };
}
export type Control = ReturnType<typeof controls>["api"];
