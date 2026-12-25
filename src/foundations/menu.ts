import type { Change, Control } from "../control";
import { diagnose } from "./diagnostics";
import { database } from "./audit";
import { core, Notice, queue, type Staff, type Right } from "./staff";

type Option = { id: string; title: string; description?: string };
type UI = {
  context(
    player: Player,
    menu: { title: string; description: string; options: Option[] },
  ): Promise<string | null>;
  input(
    player: Player,
    dialog: { title: string; fields: object[] },
  ): Promise<Record<string, unknown> | null>;
  alert(
    player: Player,
    dialog: { title: string; content: string; cancel: boolean },
  ): Promise<string | null>;
  notify(player: Player, message: { title: string; description: string }): void;
};
type Account = ReturnType<Control["inspect"]>;
type Status = ReturnType<Control["status"]>;
const pageSize = 12;
const clean = (value: string) =>
  value
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .trim();
const option = (id: string, title: string, description?: string) => ({
  id,
  title,
  description,
});
const number = (name: string, label: string, max: number) => ({
  type: "number",
  name,
  label,
  min: 1,
  max,
  step: 1,
  required: true,
});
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
    ? date.toISOString()
    : "Time unavailable";
}
export function ticketWarning() {
  const tickets = core().tickets;
  if (!tickets) return "Ticket status unavailable.";
  return tickets.required() || tickets.list().length
    ? "Ticketed joins unsupported. Results may survive rejection or expire after 15 minutes."
    : "";
}
export function panel(
  player: Player,
  staff: Staff,
  audit: ReturnType<typeof database>,
) {
  function ui() {
    staff.verify();
    return Imports.get("hmp-ui") as UI;
  }
  async function menu(title: string, description: string, options: Option[]) {
    const choice = await ui().context(player, { title, description, options });
    await staff.authorize();
    return options.some((row) => row.id === choice) ? choice : null;
  }
  async function show(title: string, content: string) {
    await ui().alert(player, { title, content, cancel: false });
  }
  function targets(online: boolean) {
    if (online)
      return PlayerManager.getAll()
        .filter((p) => /^[a-f0-9]{32}$/i.test(p.accountId))
        .map((p) => ({
          id: p.accountId.toLowerCase(),
          name: clean(p.nickname ?? ""),
          session: p.id + ":" + (core().sessions.get(p)?.connectedAt ?? ""),
          detail: "Online",
        }));
    return queue()
      .list()
      .map((row) => ({
        id: row.id,
        name: row.unverifiedNickname,
        session: String(row.entry),
        detail:
          row.lane +
          (row.position ? " #" + row.position : "") +
          " / rank " +
          row.rank +
          " / " +
          row.waitSeconds +
          "s",
      }));
  }
  async function edit(
    action: string,
    before: Account | Status,
    online = false,
    session?: string,
  ) {
    const right: Right =
      action === "boost" || action === "unboost"
        ? "boost"
        : action === "unlink"
          ? "unlink"
          : "id" in before
            ? "grant"
            : "control";
    await staff.authorize(right);
    const fields: object[] = [];
    if (action === "pause")
      fields.push(number("minutes", "Pause for how many minutes?", 60));
    if (action === "grant" || action === "permanent")
      fields.push(number("priority", "Priority rank", 100));
    if (action === "grant")
      fields.push(number("minutes", "Duration in minutes", 525600));
    fields.push({
      name: "reason",
      label: "Reason for the audit log (160 characters)",
      required: true,
      type: "text",
    });
    const input = await ui().input(player, {
      title: "Queue / " + action,
      fields,
    });
    if (!input) return;
    await staff.authorize(right);
    const reason = typeof input.reason === "string" ? clean(input.reason) : "";
    if (!reason || reason.length > 160)
      throw new Notice("Enter a reason of 1 to 160 characters.");
    let change: Change;
    let summary: string;
    if ("id" in before) {
      const id = before.id;
      if (id === staff.actor)
        throw new Notice("Another administrator must change your account.");
      if (action === "boost" || action === "unboost") {
        if (
          online ||
          !before.selection ||
          String(before.selection.entry) !== session
        )
          throw new Notice("Queue entry changed. Reopen /queueadmin.");
        change = { action, id, entry: before.selection.entry };
        summary =
          action === "boost"
            ? "Move to the front for this join, behind earlier boosts. Access checks and reserved slots still apply."
            : "Remove the boost and restore normal queue order for this join.";
      } else if (action === "unlink" || action === "revoke") {
        change = { action, id };
        summary =
          action === "unlink"
            ? "Unlink Discord. Verify ownership first. This can remove access, role priority and the player's queue place."
            : "Revoke the manual grant only. Other priority sources still apply.";
      } else if (action === "grant" || action === "permanent") {
        const priority = integer(input.priority, 100);
        const minutes =
          action === "permanent" ? null : integer(input.minutes, 525600);
        change = { action: "grant", id, priority, minutes };
        const settings = queue().settings();
        summary =
          "Set manual rank " +
          priority +
          (minutes ? " for " + minutes + " minutes." : " permanently.") +
          (settings.reserved && priority >= settings.reservePriority
            ? " This qualifies for reserved slots."
            : "");
      } else return;
      summary += "\nAccount " + id + "\n" + rank(before);
    } else if (action === "pause") {
      change = { action, minutes: integer(input.minutes, 60) };
      summary =
        "Pause all admissions, including staff, for " +
        change.minutes +
        " minutes. " +
        ticketWarning();
    } else if (action === "resume") {
      change = { action };
      summary = "Resume admissions now.";
    } else return;
    if (
      (await ui().alert(player, {
        title: "Confirm queue change",
        content: summary + "\nReason: " + reason,
        cancel: true,
      })) !== "confirm"
    )
      return;
    await staff.authorize(right);
    const auditId = await audit.begin(staff.actor, change, reason, before);
    let current: Account | Status;
    let after: Account | Status;
    try {
      await staff.authorize(right);
      if (
        "id" in before &&
        !targets(online).some(
          (row) => row.id === before.id && row.session === session,
        )
      )
        throw new Notice(
          "Player left this list or reconnected. Run /queueadmin and select them again.",
        );
      const api = queue();
      current = "id" in before ? api.inspect(before.id) : api.status();
      after = api.change(change, before.revision);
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
            "Change refused. Check the queue console and reopen /queueadmin.",
          );
    }
    try {
      await audit.finish(auditId, after, current);
    } catch (failure) {
      console.error(
        "R Queue Foundations: applied change has pending audit record",
        auditId,
        JSON.stringify({ before: recovery(current), after: recovery(after) }),
        diagnose(failure),
      );
      throw new Notice(
        "Change applied. Audit record " +
          auditId +
          " is still pending. Check the database before retrying.",
      );
    }
    ui().notify(player, {
      title: "Queue updated",
      description:
        change.action === "boost"
          ? "Boosted for this join."
          : change.action === "unboost"
            ? "Boost removed."
            : "id" in after
              ? rank(after)
              : after.paused
                ? "Admissions paused"
                : "Admissions resumed",
    });
  }
  async function inspect(
    { id, session }: { id: string; session: string },
    online: boolean,
  ) {
    const data = queue().inspect(id);
    const manual = data.manual;
    const details = manual?.active
      ? "Manual rank " +
        manual.priority +
        (manual.expired
          ? " (expired)"
          : manual.expiresAt
            ? " until " + new Date(manual.expiresAt).toISOString()
            : " (permanent)")
      : "No manual grant";
    const options = [option("back", "Back")];
    if (
      !online &&
      id !== staff.actor &&
      data.selection &&
      String(data.selection.entry) === session &&
      (await staff.allowed("boost"))
    ) {
      options.push(
        data.selection.boosted
          ? option("unboost", "Remove boost")
          : option(
              "boost",
              "Boost to front",
              "This join only. Earlier boosts go first.",
            ),
      );
    }
    if (id !== staff.actor && (await staff.allowed("grant"))) {
      options.push(
        option("grant", "Grant timed priority"),
        option("permanent", "Grant permanent priority"),
      );
      if (manual?.active) options.push(option("revoke", "Revoke manual grant"));
    }
    if (id !== staff.actor && data.linked && (await staff.allowed("unlink")))
      options.push(option("unlink", "Unlink Discord"));
    const choice = await menu(
      "Account " + id,
      rank(data) +
        " " +
        details +
        (online
          ? ". Changes affect the next join."
          : data.selection?.boosted
            ? ". Boosted for this join."
            : ""),
      options,
    );
    if (choice && choice !== "back") await edit(choice, data, online, session);
  }
  async function browse(online: boolean) {
    let page = 0,
      search = "";
    while (true) {
      await staff.authorize();
      const rows = targets(online).filter((row) =>
        (row.name + " " + row.id).toLowerCase().includes(search),
      );
      page = Math.min(page, Math.max(0, Math.ceil(rows.length / pageSize) - 1));
      const slice = rows.slice(page * pageSize, (page + 1) * pageSize);
      const options = slice.map((row, i) =>
        option(
          "row" + i,
          row.name.slice(0, 54) || "Unnamed",
          row.detail + " / " + row.id,
        ),
      );
      if (page) options.push(option("prev", "Previous page"));
      if ((page + 1) * pageSize < rows.length)
        options.push(option("next", "Next page"));
      options.push(
        option("find", "Search by name or account"),
        option("refresh", "Refresh"),
      );
      if (search) options.push(option("clear", "Clear search"));
      const choice = await menu(
        (online ? "Online" : "Waiting") + " (" + rows.length + ")",
        "Page " +
          (page + 1) +
          ". Nicknames are unverified. Check the account ID.",
        options,
      );
      if (!choice) return;
      if (choice === "next") page++;
      if (choice === "prev") page--;
      if (choice === "clear") {
        page = 0;
        search = "";
      }
      if (choice === "find") {
        const input = await ui().input(player, {
          title: "Search players",
          fields: [
            { name: "query", type: "text", label: "Name or account ID" },
          ],
        });
        if (typeof input?.query === "string") {
          page = 0;
          search = clean(input.query).toLowerCase();
        }
      }
      if (choice.startsWith("row"))
        await inspect(slice[Number(choice.slice(3))], online);
    }
  }
  async function history() {
    const cursors: string[] = [];
    while (true) {
      await staff.authorize("history");
      const rows = await audit.history(cursors.at(-1));
      await staff.authorize("history");
      const options = rows
        .slice(0, pageSize)
        .map((r, i) =>
          option(
            "log" + i,
            r.action + " / " + r.outcome + " / " + timestamp(r.recorded),
            r.reason,
          ),
        );
      if (cursors.length) options.push(option("prev", "Previous page"));
      if (rows.length > pageSize) options.push(option("next", "Next page"));
      options.push(option("back", "Back"));
      const choice = await menu(
        "Staff history",
        "Only changes made through this menu.",
        options,
      );
      if (!choice || choice === "back") return;
      if (choice === "prev") cursors.pop();
      if (choice === "next") cursors.push(rows[pageSize - 1].id);
      if (choice.startsWith("log")) {
        await staff.authorize("history");
        const row = rows[Number(choice.slice(3))];
        const request = JSON.parse(row.request) as Change;
        const details =
          request.action === "grant"
            ? "Rank " +
              request.priority +
              (request.minutes
                ? " for " + request.minutes + " minutes"
                : " permanently")
            : request.action === "boost" || request.action === "unboost"
              ? "Queue entry " + request.entry
              : request.action === "pause"
                ? request.minutes + " minutes"
                : "";
        await show(
          row.action + " / " + row.outcome,
          "Staff: " +
            row.actor +
            "\nTarget: " +
            (row.target ?? "Server") +
            "\n" +
            [timestamp(row.recorded), details, row.reason]
              .filter(Boolean)
              .join("\n"),
        );
      }
    }
  }
  return async function open() {
    while (true) {
      await staff.authorize();
      const api = queue(),
        status = api.status(),
        settings = api.settings();
      const options = [
        option("waiting", "Waiting players"),
        option("online", "Online players"),
        option("health", "Diagnostics"),
        option("settings", "Queue settings"),
        option("refresh", "Refresh"),
      ];
      if (await staff.allowed("control"))
        options.splice(
          2,
          0,
          status.paused
            ? option("resume", "Resume admissions")
            : option("pause", "Pause admissions"),
        );
      if (await staff.allowed("history"))
        options.push(option("history", "Staff history"));
      const counts = new Map<string, number>();
      const roster = api.list();
      for (const { lane } of roster)
        counts.set(lane, (counts.get(lane) ?? 0) + 1);
      const lanes = Array.from(
        counts,
        ([name, total]) => total + " " + name,
      ).join(", ");
      const summary =
        status.online +
        "/" +
        settings.capacity +
        " online, " +
        status.admitting +
        " joining, " +
        roster.length +
        " waiting. " +
        (status.paused
          ? "Paused" +
            (status.remaining === null ? "" : " (" + status.remaining + "s)")
          : "Open");
      const choice = await menu(
        "Queue management",
        [
          summary,
          lanes,
          "This session: " +
            status.admitted +
            " admitted, " +
            status.rejected +
            " rejected, " +
            status.peakWaiting +
            " peak waiting.",
          ticketWarning(),
        ]
          .filter(Boolean)
          .join("\n"),
        options,
      );
      if (!choice) return;
      if (choice === "waiting" || choice === "online")
        await browse(choice === "online");
      if (choice === "history") await history();
      if (choice === "health")
        await show(
          "Diagnostics",
          [...queue().doctor(), ticketWarning()].join("\n"),
        );
      if (choice === "settings")
        await show(
          "Queue settings",
          Object.entries(settings)
            .map(([k, v]) => k + ": " + v)
            .join("\n"),
        );
      if (choice === "pause" || choice === "resume") await edit(choice, status);
    }
  };
}
