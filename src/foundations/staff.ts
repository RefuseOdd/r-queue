import { readFileSync } from "node:fs";
import type { Control } from "../control";

type Core = {
  sessions: {
    get(player: Player): {
      principal: { provider: string; trust: string; subject: string };
      connectedAt: string;
    } | null;
  };
  groups: {
    staff?: (
      player: Player,
      rules: { key: string; minimumGrade: number }[],
    ) => Promise<boolean>;
    has?: (
      player: Player,
      key: string,
      minimumGrade?: number,
    ) => Promise<boolean>;
  };
  tickets?: { required(): boolean; list(): unknown[] };
};
export const core = () => Imports.get("hmp-core") as Core;
export function queue() {
  const api = Imports.get("r-queue").control as Control | undefined;
  if (
    api?.version !== 1 ||
    !["status", "list", "inspect", "settings", "doctor", "change"].every(
      (key) => typeof api[key as keyof Control] === "function",
    )
  )
    throw new Notice(
      "R Queue is closed or unavailable. Check the console and installed versions.",
    );
  return api;
}
export class Notice extends Error {}
const defaults = {
  view: 1,
  history: 2,
  control: 3,
  boost: 3,
  grant: 3,
  unlink: 3,
};
export type Right = keyof typeof defaults;
export function grades(path = "data/r-queue-foundations.json") {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return defaults;
    throw e;
  }
  let input: unknown;
  try {
    input = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw Error("Invalid JSON in " + path);
  }
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.entries(input).some(
      ([k, v]) =>
        !Object.hasOwn(defaults, k) ||
        typeof v !== "number" ||
        !Number.isSafeInteger(v) ||
        v < 1,
    )
  )
    throw Error("Invalid admin grades in " + path);
  const levels = { ...defaults, ...input };
  if (!Object.hasOwn(input, "boost")) levels.boost = levels.grant;
  return levels;
}
export function staff(
  player: Player,
  levels: typeof defaults,
  active: () => boolean,
) {
  const actor = String(player.accountId ?? "").toLowerCase();
  const connected = core().sessions.get(player)?.connectedAt;
  function verify() {
    const session = core().sessions.get(player);
    if (
      !active() ||
      !connected ||
      session?.connectedAt !== connected ||
      session.principal.trust !== "verified" ||
      session.principal.provider !== "host-account" ||
      session.principal.subject.toLowerCase() !== actor ||
      String(player.accountId ?? "").toLowerCase() !== actor ||
      !/^[a-f0-9]{32}$/.test(actor)
    )
      throw new Notice("A verified staff session is required.");
  }
  async function authorize(right: Right = "view") {
    verify();
    const permissions = Imports.get("hmp-admin").permissions as {
      has(player: Player, key: string): Promise<boolean>;
    };
    const grade = Math.max(levels.view, levels[right]);
    const groups = core().groups;
    const inGroup =
      typeof groups.staff === "function"
        ? await groups.staff(player, [{ key: "admin", minimumGrade: grade }])
        : typeof groups.has === "function"
          ? await groups.has(player, "admin", grade)
          : false;
    if (!(await permissions.has(player, "admin.view")) || !inGroup)
      throw new Notice("You do not have permission for this action.");
    verify();
  }
  async function allowed(right: Right) {
    try {
      await authorize(right);
      return true;
    } catch (error) {
      verify();
      if (error instanceof Notice) return false;
      throw error;
    }
  }
  return { actor, verify, authorize, allowed };
}
export type Staff = ReturnType<typeof staff>;
