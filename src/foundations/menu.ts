import type { Change, Control } from "../control";
import { diagnose } from "./diagnostics";
import { database } from "./audit";
import type {
  HistoryPage,
  PlayerRow,
  PrepareInput,
  Prompt,
  Snapshot,
  WaitingRow,
} from "./screens";
import { core, Notice, queue, type Staff, type Right } from "./staff";

type Account = ReturnType<Control["inspect"]>;
type Status = ReturnType<Control["status"]>;
type Pending = {
  token: number;
  right: Right;
  change: Change;
  before: Account | Status;
  online: boolean;
  session?: string;
  reason: string;
};

const pageSize = 12;
const listed = 300;
const labels: Record<string, [title: string, button: string]> = {
  pause: ["Pause joins", "Pause"],
  resume: ["Resume joins", "Resume"],
  boost: ["Boost to front", "Boost"],
  unboost: ["Remove boost", "Remove"],
  grant: ["Grant timed priority", "Grant priority"],
  permanent: ["Grant permanent priority", "Grant priority"],
  revoke: ["Remove manual priority", "Remove"],
  unlink: ["Unlink Discord", "Unlink"],
};
const clean = (value: string) =>
  value
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .trim();
const sentence = (text: string) => text[0].toUpperCase() + text.slice(1);

function integer(input: unknown, max: number) {
  if (typeof input !== "number" && typeof input !== "string")
    throw new Notice("Enter a number.");
  const value = Number(input);
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new Notice("Enter a whole number from 1 to " + max + ".");
  return value;
}
function rank(data: Account) {
  return (
    "Rank " +
    data.rank.priority +
    " (" +
    data.rank.reason +
    "). Discord " +
    (data.linked ? "linked" : "unlinked") +
    "."
  );
}
function recovery(state: Account | Status) {
  if ("id" in state)
    return {
      rank: state.rank,
      manual: state.manual,
      linked: state.linked,
      selection: state.selection,
    };
  return {
    paused: state.paused,
    remaining: state.remaining,
    waiting: state.waiting,
  };
}
function timestamp(value: string | number | null) {
  const date = new Date(Number(value) * 1000);
  return value !== null &&
    String(value).trim() &&
    Number.isFinite(date.getTime())
    ? date.toISOString().slice(0, 16).replace("T", " ") + " UTC"
    : "Time unavailable";
}
function formatDetails(request: Change) {
  if (request.action === "grant")
    return (
      "Rank " +
      request.priority +
      (request.minutes
        ? " for " + request.minutes + " minutes"
        : " permanently")
    );
  if (request.action === "boost" || request.action === "unboost")
    return "Queue entry " + request.entry;
  if (request.action === "pause") return request.minutes + " minutes";
  return "";
}
function brief(data: Account) {
  return {
    linked: data.linked,
    rank: data.rank,
    manual: data.manual
      ? {
          priority: data.manual.priority,
          expiresAt: data.manual.expiresAt,
          active: data.manual.active,
          expired: data.manual.expired,
        }
      : null,
  };
}
export function ticketWarning() {
  const tickets = core().tickets;
  if (!tickets) return "Ticket status unavailable.";
  return tickets.required() || tickets.list().length
    ? "Ticketed joins unsupported. Results may survive rejection or expire after 15 minutes."
    : "";
}
export function panel(staff: Staff, audit: ReturnType<typeof database>) {
  let pending: Pending | null = null;
  let busy = false;
  let serial = 0;

  function targets(online: boolean) {
    if (online)
      return PlayerManager.getAll()
        .filter((p) => /^[a-f0-9]{32}$/i.test(p.accountId))
        .map((p) => ({
          id: p.accountId.toLowerCase(),
          name: clean(p.nickname ?? ""),
          session: p.id + ":" + (core().sessions.get(p)?.connectedAt ?? ""),
        }));
    return queue()
      .list()
      .map((row) => ({
        id: row.id,
        name: clean(row.unverifiedNickname),
        lane: row.lane,
        position: row.position,
        waitSeconds: row.waitSeconds,
        session: String(row.entry),
      }));
  }

  async function snapshot(): Promise<Snapshot> {
    await staff.authorize();
    const api = queue();
    const status = api.status();
    const settings = api.settings();
    const [history, control, boost, grant, unlink] = await Promise.all([
      staff.allowed("history"),
      staff.allowed("control"),
      staff.allowed("boost"),
      staff.allowed("grant"),
      staff.allowed("unlink"),
    ]);
    await staff.authorize();
    const allWaiting = targets(false) as {
      id: string;
      name: string;
      lane: string;
      position: number;
      waitSeconds: number;
      session: string;
    }[];
    const allOnline = targets(true);
    const waiting: WaitingRow[] = allWaiting.slice(0, listed).map((row) => {
      const info = api.inspect(row.id);
      return {
        ...row,
        ...brief(info),
        boosted: !!info.selection?.boosted,
      };
    });
    const online: PlayerRow[] = allOnline.slice(0, listed).map((row) => ({
      ...row,
      ...brief(api.inspect(row.id)),
    }));
    const warning = ticketWarning();
    return {
      actor: staff.actor,
      rights: { history, control, boost, grant, unlink },
      status: {
        online: status.online,
        admitting: status.admitting,
        waiting: status.waiting,
        peakWaiting: status.peakWaiting,
        paused: status.paused,
        remaining: status.remaining,
        capacity: settings.capacity,
      },
      waiting,
      online,
      totalWaiting: allWaiting.length,
      totalOnline: allOnline.length,
      warning,
    };
  }

  async function history(cursor?: unknown): Promise<HistoryPage> {
    await staff.authorize("history");
    const bound =
      cursor === undefined || cursor === null || cursor === ""
        ? undefined
        : typeof cursor === "string"
          ? cursor
          : null;
    if (bound === null) throw new Notice("Invalid history page.");
    const rows = await audit.history(bound);
    await staff.authorize("history");
    return {
      cursor: bound ?? null,
      more: rows.length > pageSize,
      rows: rows.slice(0, pageSize).map((row) => {
        let change = "";
        try {
          change = formatDetails(JSON.parse(row.request) as Change);
        } catch {}
        return {
          id: row.id,
          title: labels[row.action]?.[0] ?? row.action,
          outcome: sentence(row.outcome),
          when: timestamp(row.recorded),
          change,
          staff: row.actor,
          player: row.target ?? "Whole server",
          reason: row.reason,
        };
      }),
    };
  }

  async function prepare(input: PrepareInput): Promise<Prompt> {
    if (busy) throw new Notice("A change is already in progress.");
    const rawAction = typeof input?.action === "string" ? input.action : "";
    if (!Object.hasOwn(labels, rawAction)) throw new Notice("Unknown action.");
    const online = input.online === true;
    const isServer = rawAction === "pause" || rawAction === "resume";
    const right: Right =
      rawAction === "boost" || rawAction === "unboost"
        ? "boost"
        : rawAction === "unlink"
          ? "unlink"
          : isServer
            ? "control"
            : "grant";
    await staff.authorize(right);
    const reason = typeof input.reason === "string" ? clean(input.reason) : "";
    if (!reason || reason.length > 160)
      throw new Notice("Enter a reason of 1 to 160 characters.");
    const api = queue();
    let before: Account | Status;
    let change: Change;
    let summary: string;
    let session: string | undefined;
    let action = rawAction;

    if (isServer) {
      before = api.status();
      if (action === "pause") {
        change = { action, minutes: integer(input.minutes, 60) };
        summary =
          "Nobody can join, including staff, for " +
          change.minutes +
          " minutes. " +
          ticketWarning();
      } else {
        change = { action: "resume" };
        summary = "Players in the queue can join again.";
      }
    } else {
      const id =
        typeof input.id === "string" ? input.id.trim().toLowerCase() : "";
      if (!/^[a-f0-9]{32}$/.test(id))
        throw new Notice("Select a player first.");
      if (id === staff.actor)
        throw new Notice("Another administrator must change your account.");
      session = typeof input.session === "string" ? input.session : "";
      if (
        !targets(online).some((row) => row.id === id && row.session === session)
      )
        throw new Notice(
          "Player left this list or reconnected. Select them again.",
        );
      before = api.inspect(id);
      if (action === "boost" || action === "unboost") {
        if (
          online ||
          !before.selection ||
          String(before.selection.entry) !== session
        )
          throw new Notice("Queue entry changed. Select them again.");
        if (before.selection.boosted !== (action === "unboost"))
          throw new Notice("Boost state already changed.");
        change = { action, id, entry: before.selection.entry };
        summary =
          action === "boost"
            ? "Move to the front for this join, behind earlier boosts. Access checks and reserved slots still apply."
            : "Remove the boost and restore normal queue order for this join.";
      } else if (action === "unlink") {
        if (!before.linked) throw new Notice("Discord is not linked.");
        change = { action, id };
        summary =
          "Unlink Discord. Verify ownership first. This can remove access, role priority and the player's queue place.";
      } else if (action === "revoke") {
        if (!before.manual?.active)
          throw new Notice("No manual priority to remove.");
        change = { action, id };
        summary =
          "Revoke the manual grant only. Other priority sources still apply.";
      } else {
        const priority = integer(input.priority, 100);
        const blank =
          action === "permanent" ||
          input.minutes === undefined ||
          input.minutes === null ||
          String(input.minutes).trim() === "";
        const minutes = blank ? null : integer(input.minutes, 525600);
        action = minutes === null ? "permanent" : "grant";
        change = { action: "grant", id, priority, minutes };
        const settings = api.settings();
        summary =
          "Set manual rank " +
          priority +
          (minutes ? " for " + minutes + " minutes." : " permanently.") +
          (settings.reserved && priority >= settings.reservePriority
            ? " This qualifies for reserved slots."
            : "");
      }
      summary += "\nAccount " + id + "\n" + rank(before);
    }
    const [title, submit] = labels[action];
    const token = ++serial;
    pending = { token, right, change, before, online, session, reason };
    return {
      token,
      title: title + "?",
      submit,
      text: summary + "\nReason: " + reason,
    };
  }

  async function confirm(token: unknown, ok: unknown): Promise<string | null> {
    if (busy || !pending || pending.token !== token) return null;
    const item = pending;
    pending = null;
    if (ok !== true) return null;
    busy = true;
    try {
      await staff.authorize(item.right);
      const auditId = await audit.begin(
        staff.actor,
        item.change,
        item.reason,
        item.before,
      );
      let current: Account | Status;
      let after: Account | Status;
      const before = item.before;
      try {
        await staff.authorize(item.right);
        if (
          "id" in before &&
          !targets(item.online).some(
            (row) => row.id === before.id && row.session === item.session,
          )
        )
          throw new Notice(
            "Player left this list or reconnected. Select them again.",
          );
        const api = queue();
        current = "id" in before ? api.inspect(before.id) : api.status();
        after = api.change(item.change, before.revision);
      } catch (error) {
        if (!(error instanceof Notice))
          console.error(
            "R Queue Foundations: change refused",
            auditId,
            diagnose(error),
          );
        try {
          await audit.finish(auditId);
        } catch (failure) {
          console.error(
            "R Queue Foundations: refused change has pending audit record",
            auditId,
            diagnose(failure),
          );
        }
        throw error instanceof Notice
          ? error
          : new Notice(
              "Change refused. Check the queue console and try again.",
            );
      }
      try {
        await audit.finish(auditId, after, current);
      } catch (failure) {
        console.error(
          "R Queue Foundations: applied change has pending audit record",
          auditId,
          JSON.stringify({
            before: recovery(current),
            after: recovery(after),
          }),
          diagnose(failure),
        );
        throw new Notice(
          "Change applied. Audit record " +
            auditId +
            " is still pending. Check the database before retrying.",
        );
      }
      return item.change.action === "boost"
        ? "Boosted for this join."
        : item.change.action === "unboost"
          ? "Boost removed."
          : "id" in after
            ? rank(after)
            : after.paused
              ? "Joins paused."
              : "Joins resumed.";
    } finally {
      busy = false;
    }
  }

  return {
    snapshot,
    history,
    prepare,
    confirm,
    cancel: () => {
      pending = null;
    },
  };
}
