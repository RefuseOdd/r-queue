import { database } from "./audit";
import { grades, Notice, staff } from "./staff";
import { diagnose } from "./diagnostics";
import { panel } from "./menu";
import { screens, type PrepareInput } from "./screens";

type Session = {
  player: Player;
  token: symbol;
  view: ReturnType<typeof panel>;
  next: number;
};

const name = "r-queue-foundations";
const levels = grades();
let audit: ReturnType<typeof database> | undefined;
const sessions = new Map<number, Session>();
const port = screens();
let stopped = false;

function report(player: Player, error: unknown, inline: boolean) {
  if (!(error instanceof Notice))
    console.error("R Queue Foundations: menu unavailable", diagnose(error));
  const text =
    error instanceof Notice
      ? error.message
      : "Queue menu unavailable. Check Foundations, database and queue resources.";
  if (inline) port.error(player, text);
  else player.sendChat(text);
}

function close(id: number, notify: boolean) {
  const row = sessions.get(id);
  if (!row) return;
  sessions.delete(id);
  row.view.cancel();
  if (notify) port.close(row.player);
}

async function push(row: Session, silent: boolean) {
  row.next = Infinity;
  try {
    const data = await row.view.snapshot();
    if (sessions.get(row.player.id) !== row) return;
    port.state(row.player, data);
    row.next = Date.now() + 2000;
  } catch (error) {
    if (sessions.get(row.player.id) !== row) return;
    close(row.player.id, true);
    if (!silent) report(row.player, error, false);
  }
}

async function open(player: Player) {
  const id = player.id;
  if (stopped || sessions.has(id)) return;
  const token = Symbol();
  const active = () => !stopped && sessions.get(id)?.token === token;
  try {
    const actor = staff(player, levels, active);
    const row: Session = {
      player,
      token,
      view: panel(actor, (audit ??= database())),
      next: Infinity,
    };
    sessions.set(id, row);
    await push(row, false);
  } catch (error) {
    if (active()) sessions.delete(id);
    report(player, error, false);
  }
}

function parse(raw: unknown) {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  return raw;
}

function live(player: Player) {
  const row = sessions.get(player.id);
  return row && row.player === player ? row : null;
}

const timer = setInterval(() => {
  const now = Date.now();
  for (const row of [...sessions.values()])
    if (now >= row.next) void push(row, true);
}, 500);
timer.unref?.();

Events.on("chatCommand", (player, _line, command) => {
  if (command.replace(/^\//, "").toLowerCase() === "queueadmin")
    void open(player);
});
Events.on("hmp:session:ended", (session: unknown) => {
  const player = (session as { player?: Player })?.player;
  if (player) close(player.id, true);
});
Events.on("playerDisconnected", (player) => close(player.id, false));
Events.onClient("rq:close", (player) => close(player.id, true));
Events.onClient("rq:history", async (player, raw) => {
  const row = live(player);
  if (!row) return;
  const data = parse(raw);
  const cursor =
    data && typeof data === "object"
      ? (data as { cursor?: unknown }).cursor
      : null;
  try {
    const page = await row.view.history(cursor);
    if (sessions.get(player.id) === row) port.history(player, page);
  } catch (error) {
    if (sessions.get(player.id) === row) report(player, error, true);
  }
});
Events.onClient("rq:prepare", async (player, raw) => {
  const row = live(player);
  if (!row) return;
  const data = parse(raw);
  try {
    const prompt = await row.view.prepare(
      (data && typeof data === "object" ? data : {}) as PrepareInput,
    );
    if (sessions.get(player.id) === row) port.confirm(player, prompt);
  } catch (error) {
    if (sessions.get(player.id) === row) report(player, error, true);
  }
});
Events.onClient("rq:confirm", async (player, raw) => {
  const row = live(player);
  if (!row) return;
  const data = parse(raw);
  const body = (data && typeof data === "object" ? data : {}) as {
    token?: unknown;
    ok?: unknown;
  };
  try {
    const text = await row.view.confirm(body.token, body.ok);
    if (sessions.get(player.id) !== row) return;
    if (text) port.notify(player, text);
    await push(row, true);
  } catch (error) {
    if (sessions.get(player.id) === row) {
      report(player, error, true);
      await push(row, true);
    }
  }
});
Events.on("resourceStop", (resource) => {
  if (resource === name) {
    stopped = true;
    clearInterval(timer);
  }
  if (resource === "hmp-mysql") audit = undefined;
  if (
    [name, "hmp-core", "hmp-admin", "hmp-mysql", "r-queue"].includes(resource)
  )
    for (const id of [...sessions.keys()]) close(id, true);
});
console.log("R Queue Foundations loaded. Use /queueadmin.");
