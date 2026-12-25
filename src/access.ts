import type { Config } from "./config";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";

export const account = z
  .string()
  .regex(/^[\da-f]{32}$/i)
  .transform((s) => s.toLowerCase());
export const snowflake = z.string().regex(/^\d{17,20}$/);
const tier = z.number().int().min(1).max(100);
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
export const grant = z
  .object({
    source: key,
    id: key,
    revision: z.number().int().nonnegative().safe(),
    accountId: account.optional(),
    discordId: snowflake.optional(),
    priority: tier,
    expiresAt: z.number().int().positive().safe().nullable(),
    active: z.boolean(),
  })
  .strict()
  .refine(
    (v) => !!v.accountId !== !!v.discordId,
    "Supply exactly one identity",
  );
const state = z
  .object({
    links: z.record(account, snowflake),
    grants: z.array(grant),
  })
  .strict();
export type Rank = { priority: number; reason: string };
export const ordinary = { priority: 0, reason: "standard" };
export class Access {
  private index = new Map<string, z.infer<typeof grant>[]>();
  private deadlines = new WeakMap<z.infer<typeof grant>, number>();
  private expired(item: z.infer<typeof grant>) {
    if (item.expiresAt === null) return false;
    const now = this.now();
    const limit = Math.min(
      this.deadlines.get(item) ?? Infinity,
      now + (item.expiresAt - this.wallTime()),
    );
    this.deadlines.set(item, limit);
    return now >= limit;
  }
  private rebuild() {
    this.index.clear();
    for (const item of this.data.grants) {
      if (!this.deadlines.has(item)) this.expired(item);
      const key = item.accountId ?? item.discordId!;
      if (!this.index.has(key)) this.index.set(key, []);
      this.index.get(key)!.push(item);
    }
  }
  private data: z.infer<typeof state>;
  private codes = new Map<string, { value: string; until: number }>();
  private grantedAt = new WeakMap<z.infer<typeof grant>, number>();
  private roles = new Map<
    string,
    {
      priority: number;
      checkedAt: number;
      waited?: number;
      until: number;
      membership: Set<string> | null;
    }
  >();

  constructor(
    private file: string,
    readonly now = Date.now,
    private wallTime = now,
    private requireFile = false,
  ) {
    this.data =
      requireFile || existsSync(file)
        ? state.parse(
            JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")),
          )
        : { links: {}, grants: [] };
    const keys = new Set(this.data.grants.map((g) => g.source + ":" + g.id));
    if (keys.size !== this.data.grants.length) throw Error("Duplicate grant");
    this.rebuild();
    if (
      new Set(Object.values(this.data.links)).size !==
      Object.keys(this.data.links).length
    )
      throw Error("Duplicate Discord link");
  }

  private save(data: typeof this.data) {
    if (this.requireFile && !existsSync(this.file))
      throw Error("Missing access.json");
    writeFileSync(this.file + ".tmp", JSON.stringify(data), {
      mode: 0o600,
      flush: true,
    });
    renameSync(this.file + ".tmp", this.file);
    this.data = data;
    this.rebuild();
  }

  apply(input: unknown) {
    const next = grant.parse(input);
    const grants = this.data.grants.slice();
    const i = grants.findIndex(
      (g) => g.source === next.source && g.id === next.id,
    );
    if (i >= 0) {
      const old = grants[i];
      if (old.accountId !== next.accountId || old.discordId !== next.discordId)
        throw Error("Grant owner mismatch");
      if (old.revision > next.revision) return "stale";
      if (old.revision === next.revision) {
        if (JSON.stringify(old) !== JSON.stringify(next))
          throw Error("Conflicting revision");
        return "duplicate";
      }
      const deadline = this.deadlines.get(old);
      if (
        next.source !== "manual" &&
        deadline !== undefined &&
        old.expiresAt !== null &&
        next.expiresAt !== null &&
        next.expiresAt <= old.expiresAt
      ) {
        this.deadlines.set(next, deadline - (old.expiresAt - next.expiresAt));
      }
      grants[i] = next;
    } else grants.push(next);
    const previous = this.data.grants[i];
    this.save({ ...this.data, grants });
    const continuous =
      previous?.active &&
      next.active &&
      !this.expired(previous) &&
      !this.expired(next);
    this.grantedAt.set(
      next,
      continuous ? (this.grantedAt.get(previous) ?? 0) : this.now(),
    );
    return "applied";
  }

  manual(id: string, priority: number, expiresAt: number | null) {
    const accountId = account.parse(id);
    const old = this.data.grants.find(
      (g) => g.source === "manual" && g.id === accountId,
    );
    if (!priority && !old?.active) return "unchanged";
    return this.apply({
      source: "manual",
      id: accountId,
      accountId,
      priority: priority || 1,
      expiresAt,
      active: priority > 0,
      revision: (old?.revision ?? 0) + 1,
    });
  }

  private linkChanges = new Map<string, number>();
  inspect(id: string) {
    const manual = this.index
      .get(id)
      ?.find((g) => g.source === "manual" && g.id === id);
    return {
      id,
      rank: { ...this.rank(id) },
      linked: !!this.linked(id),
      linkRevision: this.linkChanges.get(id) ?? 0,
      manual: manual
        ? {
            revision: manual.revision,
            priority: manual.priority,
            expiresAt: manual.expiresAt,
            active: manual.active,
            expired: this.expired(manual),
          }
        : null,
    };
  }

  counts() {
    return {
      links: Object.keys(this.data.links).length,
      grants: this.data.grants.length,
    };
  }
  linked(id: string) {
    return this.data.links[id];
  }
  private forget(id: string) {
    this.codes.delete(id);
  }

  prune() {
    for (const [id, r] of this.roles)
      if (r.until <= this.now()) this.roles.delete(id);
    for (const [id, c] of this.codes)
      if (c.until <= this.now()) this.codes.delete(id);
  }

  code(id: string, now = this.now()) {
    const old = this.codes.get(id);
    if (old && old.until > now) return old.value;
    const value = randomBytes(8).toString("hex");
    this.codes.set(id, { value, until: now + 120000 });
    return value;
  }

  linkHint(id: string) {
    const now = this.now();
    const code = this.code(id, now);
    const seconds = Math.ceil((this.codes.get(id)!.until - now) / 1000);
    return "/link " + code + " (" + seconds + "s left)";
  }

  redeem(value: string, discordId: string) {
    snowflake.parse(discordId);
    const entry = [...this.codes].find(
      ([, c]) => c.value === value && c.until > this.now(),
    );
    if (
      !entry ||
      this.linked(entry[0]) ||
      Object.values(this.data.links).includes(discordId)
    )
      return false;
    const id = account.parse(entry[0]);
    this.save({ ...this.data, links: { ...this.data.links, [id]: discordId } });
    this.linkChanges.set(id, (this.linkChanges.get(id) ?? 0) + 1);
    this.forget(id);
    return true;
  }

  unlink(id: string) {
    const links = { ...this.data.links };
    const discordId = links[id];
    delete links[id];
    this.save({ ...this.data, links });
    this.roles.delete(discordId);
    this.linkChanges.set(id, (this.linkChanges.get(id) ?? 0) + 1);
    this.forget(id);
  }

  cache(
    discordId: string,
    priority: number,
    roles: string[] | null = null,
    waited?: number,
  ) {
    const checkedAt = this.now();
    this.roles.set(discordId, {
      priority,
      checkedAt,
      waited,
      until: checkedAt + 60000,
      membership: roles && new Set(roles),
    });
  }

  admission(id: string, rules: Config["discord"]) {
    const roles = rules?.allowedRoles ?? [];
    const membership = rules?.requireMember || roles.length > 0;
    if (!membership && !rules?.requireLink) return "allow";
    const linked = this.linked(id);
    if (!linked) return "link";
    if (!membership) return "allow";
    const record = this.roles.get(linked);
    if (!record || record.until <= this.now()) return "checking";
    if (!record.membership) return "join";
    if (roles.length && !roles.some((role) => record.membership?.has(role)))
      return "role";
    return { checkedAt: record.checkedAt, waited: record.waited };
  }

  cached(id: string) {
    return (this.roles.get(id)?.until ?? 0) > this.now();
  }
  rank(id: string, before = Infinity): Rank {
    const discord = this.linked(id);
    const role = this.roles.get(discord);
    let best =
      role &&
      role.checkedAt < before &&
      role.priority &&
      role.until > this.now()
        ? { priority: role.priority, reason: "Discord" }
        : ordinary;
    for (const g of [
      ...(this.index.get(id) ?? []),
      ...(this.index.get(discord) ?? []),
    ]) {
      if (
        !g.active ||
        this.expired(g) ||
        (this.grantedAt.get(g) ?? 0) >= before ||
        g.priority <= best.priority
      )
        continue;
      best = { priority: g.priority, reason: g.source };
    }
    return { ...best };
  }
}
