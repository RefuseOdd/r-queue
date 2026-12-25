import { account, type Access, type Rank } from "./access";
import type { Config } from "./config";

type Request = Pick<
  PendingConnection,
  "accountId" | "reject" | "update" | "isPending"
> &
  Partial<Pick<PendingConnection, "nickname">>;
type Entry = {
  id: string;
  request: Request;
  arrived: number;
  ticket: number;
  boost?: number;
  boostRevision?: number;
  nickname: string;
  resolve: () => void;
  notify: number;
  provisionalUntil?: number;
  verification?: {
    remaining: number;
    observed: number;
    waited?: number;
    paused: boolean;
  };
};
type Candidate = Entry & Rank & { returning: boolean };
type Hold = { request: Request; reserved: boolean; decided?: number };
function pending(request: Request) {
  try {
    return request.isPending();
  } catch {
    return false;
  }
}

export class Queue {
  private waiting = new Map<string, Entry>();
  private holds = new Map<string, Hold>();
  private online = new Map<string, boolean>();
  private grace = new Map<string, number>();
  private cooldown = new Map<string, number>();
  private serial = 0;
  private turns = 0;
  private next = 0;
  private deadline?: number;
  private reserveOnly = false;
  private stopped = false;
  private admitted = 0;
  private rejected = 0;
  private peakWaiting = 0;
  paused = false;

  constructor(
    private config: Config,
    private rank: (id: string, before?: number) => Rank,
    private hint: (id: string) => string = () => "",
    private checking: (id: string) => boolean = () => false,
    private admission?: (id: string) => ReturnType<Access["admission"]>,
    private backlogged: (id: string) => boolean = () => false,
    private lookup: (id: string) => { waited: number } | undefined = () =>
      undefined,
  ) {
    this.paused = config.startPaused;
    if (
      (config.discord?.requireLink ||
        config.discord?.requireMember ||
        config.discord?.allowedRoles?.length) &&
      !admission
    )
      throw Error("Discord access check required");
  }

  private restriction(id: string, result = this.admission?.(id)) {
    const code = this.config.discord?.inviteCode;
    const invite = code ? " | discord.gg/" + code : "";
    if (result === "link") {
      const hint = this.hint(id);
      return hint
        ? "Link Discord and reconnect" + hint + invite
        : "Discord linking unavailable. Try again later." + invite;
    }
    if (result === "join")
      return "Join the Discord server, wait one minute and reconnect." + invite;
    if (result === "role")
      return (
        "A required Discord role is missing. Wait one minute after receiving it before reconnecting." +
        invite
      );
    return result === "checking" ? "checking" : undefined;
  }

  private prune(now: number) {
    let count = 0;
    for (const e of this.waiting.values()) {
      if (!pending(e.request)) {
        this.finish(e);
        continue;
      }
      const decision = this.admission?.(e.id);
      const restriction = this.restriction(e.id, decision);
      if (restriction && restriction !== "checking") {
        this.finish(e, restriction);
        continue;
      }
      const budget = e.verification;
      const timing =
        budget || restriction === "checking" ? this.lookup(e.id) : undefined;
      if (budget) {
        const end = typeof decision === "object" ? decision.checkedAt : now;
        const elapsed = Math.max(0, end - budget.observed);
        const waited =
          typeof decision === "object"
            ? (decision.waited ?? timing?.waited)
            : timing?.waited;
        const waiting =
          waited !== undefined && budget.waited !== undefined
            ? Math.max(0, waited - budget.waited)
            : budget.paused
              ? elapsed
              : 0;
        budget.remaining -= Math.max(0, elapsed - waiting);
      }
      if (budget && budget.remaining <= 0) {
        this.finish(e, "Could not verify Discord membership. Try again later.");
        continue;
      }
      if (restriction === "checking") {
        if (!e.verification) e.notify = 0;
        e.verification = {
          remaining: budget?.remaining ?? 15000,
          observed: now,
          waited: timing?.waited,
          paused: this.backlogged(e.id),
        };
        if (e.notify <= now) {
          try {
            e.request.update(
              this.config.queueName + " | Checking Discord access",
            );
            e.notify = now + 10000;
          } catch {
            this.finish(e, "Queue connection lost");
            continue;
          }
        }
      } else if (e.verification !== undefined) {
        delete e.verification;
        e.notify = 0;
      }
      if (
        count < this.config.maxWaiting ||
        this.rank(e.id, e.provisionalUntil).priority ||
        (this.grace.get(e.id) ?? 0) > now
      ) {
        if (e.provisionalUntil !== undefined && e.verification === undefined)
          e.notify = 0;
        delete e.provisionalUntil;
      } else {
        if (
          !this.checking(e.id) ||
          (e.provisionalUntil !== undefined && now >= e.provisionalUntil)
        ) {
          this.finish(e, "Queue full. Try again later." + this.hint(e.id));
          continue;
        }
        if (e.provisionalUntil === undefined) {
          e.provisionalUntil = now + 10000;
          if (!e.verification) e.notify = 0;
        }
      }
      if (
        e.provisionalUntil !== undefined &&
        e.verification === undefined &&
        e.notify <= now
      ) {
        try {
          e.request.update(
            this.config.queueName + " | Checking Discord priority",
          );
          e.notify = now + 10000;
        } catch {
          this.finish(e, "Queue connection lost");
          continue;
        }
      }
      count++;
    }
  }

  private reject(request: Request, reason: string) {
    this.rejected++;
    return request.reject(reason);
  }
  join(request: Request, now = Date.now()) {
    const result = account.safeParse(request.accountId);
    if (!result.success || this.stopped)
      return this.reject(request, "Queue unavailable");
    const id = result.data;
    const stale = this.waiting.get(id);
    if (stale && !pending(stale.request)) this.finish(stale);
    const held = this.holds.get(id);
    if (
      this.waiting.has(id) ||
      (held && pending(held.request)) ||
      this.online.has(id)
    )
      return this.reject(request, "Account already joining or online");
    const restriction = this.restriction(id);
    if (restriction && restriction !== "checking")
      return this.reject(request, restriction);
    if (this.waiting.size >= this.config.maxWaiting) this.prune(now);
    let provisionalUntil: number | undefined;
    if (this.waiting.size >= this.config.maxWaiting) {
      if (this.waiting.size >= this.config.maxWaiting + this.config.overflow)
        return this.reject(
          request,
          "Queue full. Try again later." + this.hint(id),
        );
      if (!this.rank(id).priority && (this.grace.get(id) ?? 0) <= now) {
        if (!this.checking(id))
          return this.reject(
            request,
            "Queue full. Try again later." + this.hint(id),
          );
        provisionalUntil = now + 10000;
      }
    }
    this.peakWaiting = Math.max(this.peakWaiting, this.waiting.size + 1);
    return new Promise<void>((resolve) =>
      this.waiting.set(id, {
        id,
        request,
        arrived: now,
        ticket: ++this.serial,
        nickname: (request.nickname ?? "")
          .replace(
            /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
            "",
          )
          .slice(0, 64),
        resolve,
        notify: 0,
        provisionalUntil,
      }),
    );
  }

  connected(id: string, inherited = false) {
    id = id.toLowerCase();
    if (!inherited && !this.online.has(id)) this.admitted++;
    const retry = this.waiting.get(id);
    if (retry) this.finish(retry, "Account already online");
    this.online.set(
      id,
      this.holds.get(id)?.reserved ??
        this.rank(id).priority >= this.config.reservePriority,
    );
    this.holds.delete(id);
    this.grace.delete(id);
  }

  restore(id: string) {
    if (
      this.online.has(id) &&
      this.rank(id).priority >= this.config.reservePriority
    )
      this.online.set(id, true);
  }
  disconnected(id: string, now: number) {
    id = id.toLowerCase();
    if (!this.online.delete(id)) return;
    if (this.config.reconnectSeconds && (this.cooldown.get(id) ?? 0) <= now) {
      this.grace.set(id, now + this.config.reconnectSeconds * 1000);
      this.cooldown.set(id, now + 600000);
    }
  }

  private finish(e: Entry, reason?: string) {
    this.waiting.delete(e.id);
    try {
      if (reason) this.reject(e.request, reason);
    } catch {
    } finally {
      e.resolve();
    }
  }

  selection(id: string) {
    const e = this.waiting.get(id);
    if (!e || !pending(e.request)) return null;
    return {
      entry: e.ticket,
      boosted: e.boost !== undefined,
      revision: e.boostRevision ?? 0,
    };
  }

  boost(id: string, ticket: number, enable: boolean) {
    const e = this.waiting.get(id);
    if (
      !e ||
      e.ticket !== ticket ||
      !pending(e.request) ||
      this.holds.has(id) ||
      enable === (e.boost !== undefined)
    )
      return false;
    e.boostRevision = ++this.serial;
    e.boost = enable ? e.boostRevision : undefined;
    e.notify = 0;
    return true;
  }

  private lanes(now: number) {
    const boosted: Candidate[] = [],
      ordinary: Candidate[] = [],
      priority: Candidate[] = [];
    for (const e of this.waiting.values()) {
      if (
        this.holds.has(e.id) ||
        e.verification !== undefined ||
        e.provisionalUntil !== undefined
      )
        continue;
      const c = {
        ...e,
        ...this.rank(e.id),
        returning: (this.grace.get(e.id) ?? 0) > now,
      };
      if (c.boost !== undefined) boosted.push(c);
      else if (c.priority || c.returning) priority.push(c);
      else ordinary.push(c);
    }
    priority.sort(
      (a, b) =>
        Number(b.returning) - Number(a.returning) || b.priority - a.priority,
    );
    boosted.sort((a, b) => a.boost! - b.boost!);
    return { boosted, ordinary, priority };
  }

  private available() {
    const used = this.online.size + this.holds.size;
    const reserved = [
      ...this.online.values(),
      ...[...this.holds.values()].map((h) => h.reserved),
    ].filter(Boolean).length;
    return {
      total: this.config.capacity - used,
      public: this.config.capacity - this.config.reserved - (used - reserved),
    };
  }

  tick(now: number, checking = false) {
    for (const map of [this.grace, this.cooldown])
      for (const [id, until] of map) if (until <= now) map.delete(id);
    for (const [id, h] of this.holds) {
      if (pending(h.request)) continue;
      h.decided ??= now;
      if (now - h.decided >= 1000) this.holds.delete(id);
    }
    this.prune(now);
    const { boosted, ordinary, priority } = this.lanes(now);
    const free = this.available();
    const open =
      !this.paused &&
      now >= this.next &&
      free.total > 0 &&
      boosted.length + ordinary.length + priority.length > 0;
    const special = free.public <= 0;
    if (!open || !checking) this.deadline = undefined;
    else if (this.deadline === undefined || (this.reserveOnly && !special))
      this.deadline = now + 2000;
    this.reserveOnly = special;
    if (open && now >= (this.deadline ?? 0)) {
      const reserved = (e: Candidate) =>
        e.priority >= this.config.reservePriority;
      const chosen = special
        ? (boosted.find(reserved) ?? priority.find(reserved))
        : (boosted[0] ??
          (priority.length &&
          (!ordinary.length || this.turns < this.config.priorityTurns)
            ? priority[0]
            : ordinary[0]));
      if (chosen) {
        if (!special && chosen.boost === undefined)
          this.turns =
            ordinary.length && chosen === priority[0] ? this.turns + 1 : 0;
        this.holds.set(chosen.id, {
          request: chosen.request,
          reserved: chosen.priority >= this.config.reservePriority,
        });
        this.deadline = undefined;
        this.next = now + this.config.intervalMs;
        this.finish(chosen);
      }
    }
    for (const lane of [boosted, ordinary, priority]) {
      let position = 0;
      for (const c of lane) {
        const e = this.waiting.get(c.id);
        if (!e) continue;
        position++;
        if (e.notify > now) continue;
        e.notify = now + 10000;
        const label =
          c.boost !== undefined
            ? "Boosted"
            : c.returning
              ? "Reconnect"
              : c.priority
                ? "Priority"
                : "Standard";
        try {
          e.request.update(
            `${this.config.queueName} | ${this.paused ? "Paused | " : ""}${label} #${position} | ${this.waiting.size} waiting${this.hint(e.id)}`,
          );
        } catch {
          this.finish(e, "Queue connection lost");
        }
      }
    }
  }

  provisional() {
    return [...this.waiting.values()]
      .filter((entry) => entry.provisionalUntil !== undefined)
      .map((entry) => entry.id);
  }
  ids() {
    return [...this.waiting.keys()];
  }
  roster(now: number) {
    const rows = this.list(now);
    const eligible = new Set(
      rows.filter((row) => row.lane !== "checking").map((row) => row.id),
    );
    const { boosted, ordinary, priority } = this.lanes(now);
    const positions = new Map<string, number>();
    for (const lane of [boosted, ordinary, priority]) {
      let position = 0;
      for (const entry of lane)
        if (eligible.has(entry.id)) positions.set(entry.id, ++position);
    }
    return rows.map((row) => ({
      ...row,
      entry: this.waiting.get(row.id)!.ticket,
      position: positions.get(row.id) ?? null,
    }));
  }

  list(now: number) {
    return [...this.waiting.values()]
      .filter((e) => pending(e.request))
      .map((e) => {
        const rank = this.rank(e.id);
        const lane =
          e.verification ||
          e.provisionalUntil !== undefined ||
          this.admission?.(e.id) === "checking"
            ? "checking"
            : this.holds.has(e.id)
              ? "held"
              : e.boost !== undefined
                ? "boosted"
                : (this.grace.get(e.id) ?? 0) > now
                  ? "reconnect"
                  : rank.priority
                    ? "priority"
                    : "standard";
        return {
          id: e.id,
          unverifiedNickname: e.nickname,
          lane,
          rank: rank.priority,
          waitSeconds: Math.max(0, Math.floor((now - e.arrived) / 1000)),
        };
      });
  }
  status() {
    return {
      admitted: this.admitted,
      rejected: this.rejected,
      peakWaiting: this.peakWaiting,
      online: this.online.size,
      admitting: this.holds.size,
      waiting: Array.from(this.waiting.values()).filter((e) =>
        pending(e.request),
      ).length,
      paused: this.paused,
    };
  }
  stop() {
    this.stopped = true;
    for (const e of this.waiting.values())
      this.finish(e, "Queue restarting. Please reconnect.");
  }
}
