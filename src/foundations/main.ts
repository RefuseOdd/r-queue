import { database } from "./audit";
import { grades, Notice, staff } from "./staff";
import { diagnose } from "./diagnostics";
import { panel } from "./menu";

const name = "r-queue-foundations";
const levels = grades();
let audit: ReturnType<typeof database> | undefined;
const sessions = new Map<number, symbol>();
let stopped = false;

async function open(player: Player) {
  const id = player.id;
  if (stopped || sessions.has(id)) return;
  const token = Symbol();
  sessions.set(id, token);
  const active = () => sessions.get(id) === token;
  try {
    const actor = staff(player, levels, active);
    await panel(player, actor, (audit ??= database()))();
  } catch (error) {
    if (!(error instanceof Notice))
      console.error("R Queue Foundations: menu unavailable", diagnose(error));
    if (active())
      player.sendChat(
        error instanceof Notice
          ? error.message
          : "Queue menu unavailable. Check Foundations, database and queue resources.",
      );
  } finally {
    if (active()) sessions.delete(id);
  }
}
Events.on("chatCommand", (player, _line, command) => {
  if (command.replace(/^\//, "").toLowerCase() === "queueadmin")
    void open(player);
});
Events.on("hmp:session:ended", (session: unknown) => {
  const player = (session as { player?: Player })?.player;
  if (player) sessions.delete(player.id);
});
Events.on("playerDisconnected", (player) => sessions.delete(player.id));
Events.on("resourceStop", (resource) => {
  if (resource === name) stopped = true;
  if (resource === "hmp-mysql") audit = undefined;
  if (
    [name, "hmp-ui", "hmp-core", "hmp-admin", "hmp-mysql", "r-queue"].includes(
      resource,
    )
  )
    sessions.clear();
});
console.log("R Queue Foundations loaded. Use /queueadmin.");
