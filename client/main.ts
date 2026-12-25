const page = "fw://resources/r-queue-foundations/ui/index.html";
let view = -1;
let ready = false;
let state: unknown = null;
let focused = false;
let deadline = 0;

function read(raw: unknown) {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}
function send(event: string, data: unknown) {
  if (view >= 0 && ready) Web.emit(view, event, data);
}
function fail(message: string) {
  if (view >= 0) Web.destroyView(view);
  view = -1;
  ready = false;
  state = null;
  focused = false;
  deadline = 0;
  Events.emitServer("rq:close");
  Game.notify(message);
}
function draw() {
  if (!state) {
    if (view >= 0 && ready) {
      Web.focusView(view, false);
      Web.hideView(view);
    } else if (view >= 0) {
      Web.destroyView(view);
      view = -1;
      deadline = 0;
    }
    focused = false;
    return;
  }
  if (view < 0) {
    try {
      view = Web.createView(page, { visible: true, focus: false, zIndex: 840 });
    } catch {
      return fail("Queue menu unavailable.");
    }
    if (view < 0) return fail("Queue menu unavailable.");
    deadline = Date.now() + 5000;
    Web.on(view, "ready", () => {
      ready = true;
      deadline = 0;
      draw();
    });
    Web.on(view, "close", () => {
      state = null;
      draw();
      Events.emitServer("rq:close");
    });
    Web.on(view, "history", (data) =>
      Events.emitServer("rq:history", read(data)),
    );
    Web.on(view, "prepare", (data) =>
      Events.emitServer("rq:prepare", read(data)),
    );
    Web.on(view, "confirm", (data) =>
      Events.emitServer("rq:confirm", read(data)),
    );
  }
  if (!ready) return;
  Web.showView(view);
  if (!focused) {
    focused = true;
    Web.focusView(view, true);
  }
  Web.emit(view, "state", state);
}

const expiry = setInterval(() => {
  if (view >= 0 && !ready && deadline > 0 && Date.now() > deadline)
    fail("Queue menu failed to load.");
}, 1000);

Events.on("rq:state", (raw) => {
  const next = read(raw);
  if (!next || typeof next !== "object") return;
  state = next;
  draw();
});
Events.on("rq:history", (raw) => {
  const data = read(raw);
  if (data) send("history", data);
});
Events.on("rq:confirm", (raw) => {
  const data = read(raw);
  if (data) send("confirm", data);
});
Events.on("rq:error", (raw) => {
  const data = read(raw);
  if (data) send("error", data);
});
Events.on("rq:close", () => {
  send("reset", {});
  state = null;
  draw();
});
Events.on("rq:notify", (raw) => {
  const data = read(raw) as { text?: unknown } | null;
  if (!data) return;
  send("done", data);
  Game.notify(String(data.text ?? ""));
});
Events.on("resourceStop", (name) => {
  if (name !== "r-queue-foundations") return;
  clearInterval(expiry);
  if (view >= 0) Web.destroyView(view);
  view = -1;
  ready = false;
  state = null;
  focused = false;
  deadline = 0;
});
