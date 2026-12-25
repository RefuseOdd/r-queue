import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

type Handler = (...args: unknown[]) => void;

class FakeElement {
  tagName: string;
  id = "";
  className = "";
  hidden = false;
  disabled = false;
  value = "";
  name = "";
  type = "";
  placeholder = "";
  min = 0;
  max = 0;
  step = 0;
  maxLength = 0;
  drawn = "";
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  onclick: Handler | null = null;
  onmousedown: Handler | null = null;
  oninput: Handler | null = null;
  onsubmit: Handler | null = null;
  focused = false;
  private text = "";

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get textContent(): string {
    if (this.children.length === 0) return this.text;
    return this.text + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this.text = String(value);
    this.children = [];
  }

  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
    if (name === "id") this.id = value;
    if (name === "class") this.className = value;
    if (name === "hidden") this.hidden = true;
    if (name === "name") this.name = value;
    if (name === "type") this.type = value;
  }

  focus() {
    this.focused = true;
  }

  scrollIntoView() {}

  append(...items: (FakeElement | string)[]) {
    for (const item of items) {
      if (typeof item === "string") {
        this.text += item;
      } else {
        item.parentNode = this;
        this.children.push(item);
      }
    }
  }

  prepend(...items: FakeElement[]) {
    for (let i = items.length - 1; i >= 0; i--) {
      items[i].parentNode = this;
      this.children.unshift(items[i]);
    }
  }

  replaceChildren(...items: (FakeElement | string)[]) {
    this.text = "";
    this.children = [];
    this.append(...items);
  }

  replaceWith(node: FakeElement) {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) {
      node.parentNode = this.parentNode;
      this.parentNode.children[index] = node;
    }
  }

  private matchesPart(part: string): boolean {
    let rest = part;
    if (rest.startsWith("#")) return this.id === rest.slice(1);
    const attr = rest.match(/^\[name="([^"]+)"\]$/);
    if (attr) return this.name === attr[1];
    const classes: string[] = [];
    const pieces = rest.split(".");
    const tag = pieces.shift() || "";
    for (const cls of pieces) if (cls) classes.push(cls);
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    const own = this.className.split(/\s+/).filter(Boolean);
    return classes.every((cls) => own.includes(cls));
  }

  private matchesSelector(selector: string): boolean {
    const parts = selector.trim().split(/\s+/);
    const last = parts.pop();
    if (!last || !this.matchesPart(last)) return false;
    let cursor = this.parentNode;
    for (let i = parts.length - 1; i >= 0; i--) {
      while (cursor && !cursor.matchesPart(parts[i]))
        cursor = cursor.parentNode;
      if (!cursor) return false;
      cursor = cursor.parentNode;
    }
    return true;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matchesSelector(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function parseHtml(html: string) {
  const root = new FakeElement("body");
  const stack = [root];
  const body = html.match(/<body>([\s\S]*)<\/body>/)?.[1] ?? "";
  const voids = new Set(["input", "hr", "br"]);
  const regex = /<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/gi;
  for (const match of body.matchAll(regex)) {
    const [, closing, rawTag, rawAttrs, text] = match;
    if (text) {
      if (text.trim()) stack[stack.length - 1].append(text);
      continue;
    }
    const tag = rawTag.toLowerCase();
    if (tag === "script") continue;
    if (closing) {
      if (
        stack.length > 1 &&
        stack[stack.length - 1].tagName === tag.toUpperCase()
      )
        stack.pop();
      continue;
    }
    const el = new FakeElement(tag);
    for (const attr of rawAttrs.matchAll(/([a-z0-9-]+)(?:="([^"]*)")?/gi)) {
      el.setAttribute(attr[1], attr[2] ?? "");
    }
    stack[stack.length - 1].append(el);
    if (!voids.has(tag)) stack.push(el);
  }
  return root;
}

function loadPage() {
  const root = join(process.cwd(), "ui");
  const body = parseHtml(readFileSync(join(root, "index.html"), "utf8"));
  const listeners = new Map<string, Handler[]>();
  const calls: [string, unknown][] = [];
  const document = {
    querySelector: (selector: string) => body.querySelector(selector),
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  };
  const win = {
    addEventListener(name: string, fn: Handler) {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    },
  };
  const context = vm.createContext({
    document,
    window: win,
    callEvent: (name: string, raw: string | null) =>
      calls.push([name, raw ? JSON.parse(raw) : null]),
    JSON,
    Math,
    Date,
    Number,
    String,
    Array,
    Object,
  });
  vm.runInContext(readFileSync(join(root, "kit.js"), "utf8"), context);
  vm.runInContext(readFileSync(join(root, "queue.js"), "utf8"), context);
  const emit = (name: string, detail: unknown) => {
    for (const fn of listeners.get(name) ?? []) fn({ detail });
  };
  const key = (k: string, target?: FakeElement) => {
    for (const fn of listeners.get("keydown") ?? [])
      fn({ key: k, target, preventDefault() {} });
  };
  const press = (label: string, within?: FakeElement) => {
    const scope = within ?? body;
    const btn = scope
      .querySelectorAll("button")
      .find((el) => el.textContent === label);
    assert.ok(btn, "Missing button: " + label);
    assert.ok(!btn.disabled, "Button disabled: " + label);
    btn.onclick?.();
  };
  return { body, calls, emit, key, press };
}

function sampleState(overrides: Record<string, unknown> = {}) {
  return {
    actor: "aa".repeat(16),
    rights: {
      history: true,
      control: true,
      boost: true,
      grant: true,
      unlink: true,
    },
    status: {
      online: 1,
      admitting: 0,
      waiting: 1,
      peakWaiting: 3,
      paused: false,
      remaining: null,
      capacity: 128,
    },
    waiting: [
      {
        id: "bb".repeat(16),
        name: "<b>Ann</b>",
        lane: "standard",
        position: 1,
        waitSeconds: 45,
        session: "101",
        boosted: false,
        linked: true,
        rank: { priority: 0, reason: "standard" },
        manual: null,
      },
    ],
    online: [
      {
        id: "cc".repeat(16),
        name: "Ben",
        session: "2:start",
        linked: false,
        rank: { priority: 20, reason: "manual" },
        manual: { priority: 20, expiresAt: null, active: true, expired: false },
      },
    ],
    totalWaiting: 1,
    totalOnline: 1,
    warning: "",
    ...overrides,
  };
}

test("dashboard renders names as text, displays ticket warning and keeps actions after History round-trip", () => {
  const p = loadPage();
  assert.deepEqual(p.calls, [["ready", null]]);
  p.emit("state", sampleState({ warning: "Ticketed joins unsupported." }));
  assert.equal(p.body.querySelector("#warn")?.hidden, false);
  assert.equal(
    p.body.querySelector("#warn")?.textContent,
    "Ticketed joins unsupported.",
  );
  assert.equal(p.body.querySelector(".scroll b b"), null);
  assert.equal(p.body.querySelector(".scroll b")?.textContent, "<b>Ann</b>");

  const pages = p.body.querySelectorAll("#pages button");
  assert.deepEqual(
    pages.map((el) => el.textContent),
    ["Waiting1", "Online1", "History"],
  );
  pages[2].onclick?.();
  p.emit("history", {
    cursor: null,
    more: false,
    rows: [
      {
        id: "9",
        title: "Boost to front",
        outcome: "Completed",
        when: "2026-01-01 00:00 UTC",
        change: "Queue entry 101",
        staff: "aa".repeat(16),
        player: "bb".repeat(16),
        reason: "Event",
      },
    ],
  });
  assert.equal(p.body.querySelectorAll("#does button").length, 0);

  p.body.querySelectorAll("#pages button")[0].onclick?.();
  assert.ok(p.body.querySelectorAll("#does button").length >= 2);
  p.body.querySelector("#note")!.value = "Support";
  p.press("Boost to front");
  assert.deepEqual(p.calls.at(-1), [
    "prepare",
    {
      action: "boost",
      id: "bb".repeat(16),
      online: false,
      session: "101",
      reason: "Support",
    },
  ]);
});

test("live refresh updates button handlers with the new session token", () => {
  const p = loadPage();
  p.emit("state", sampleState());
  const next = sampleState();
  next.waiting[0].session = "202";
  p.emit("state", next);
  p.body.querySelector("#note")!.value = "Reconnected";
  p.press("Boost to front");
  assert.deepEqual(p.calls.at(-1), [
    "prepare",
    {
      action: "boost",
      id: "bb".repeat(16),
      online: false,
      session: "202",
      reason: "Reconnected",
    },
  ]);
});

test("history fetch error clears loading state, preserves cursors and displays the error visibly", () => {
  const p = loadPage();
  p.emit("state", sampleState());
  p.body.querySelectorAll("#pages button")[2].onclick?.();
  assert.match(p.body.querySelector(".scroll")!.textContent, /Loading history/);
  p.emit("error", { text: "Database offline." });
  assert.equal(p.body.querySelector("#listErr")?.hidden, false);
  assert.equal(
    p.body.querySelector("#listErr")?.textContent,
    "Database offline.",
  );
  assert.doesNotMatch(
    p.body.querySelector(".scroll")!.textContent,
    /Loading history/,
  );

  p.emit("history", {
    cursor: null,
    more: true,
    rows: [
      {
        id: "50",
        title: "Pause joins",
        outcome: "Completed",
        when: "2026-01-01 00:00 UTC",
        change: "5 minutes",
        staff: "aa".repeat(16),
        player: "Whole server",
        reason: "Test",
      },
    ],
  });
  assert.equal(p.body.querySelector("#listErr")?.hidden, true);
  p.press("Older", p.body.querySelector("#pager")!);
  p.emit("history", { cursor: "stale-cursor", more: false, rows: [] });
  assert.equal(p.body.querySelectorAll(".scroll .row").length, 1);
  p.emit("error", { text: "Page failed." });
  const pagerBtns = p.body.querySelectorAll("#pager button");
  assert.equal(pagerBtns[0].disabled, true);
  assert.equal(pagerBtns[1].disabled, false);
});

test("failed confirmation marks the modal stale and prevents resending a consumed token", () => {
  const p = loadPage();
  p.emit("state", sampleState());
  p.emit("confirm", {
    token: 7,
    title: "Boost to front?",
    submit: "Boost",
    text: "Confirm boost",
  });
  const cancelBtn = p.body
    .querySelectorAll("#cardBtns button")
    .find((el) => el.textContent === "Cancel");
  assert.ok(cancelBtn);
  const beforeEnter = p.calls.length;
  p.key("Enter", cancelBtn);
  assert.equal(p.calls.length, beforeEnter);

  p.press("Boost", p.body.querySelector("#cardBtns")!);
  assert.deepEqual(p.calls.at(-1), ["confirm", { token: 7, ok: true }]);

  const count = p.calls.length;
  p.emit("error", { text: "Player left this list or reconnected." });
  assert.equal(
    p.body.querySelector("#cardErr")?.textContent,
    "Player left this list or reconnected.",
  );
  assert.deepEqual(
    p.body.querySelectorAll("#cardBtns button").map((el) => el.textContent),
    ["Close"],
  );
  p.key("Escape");
  assert.equal(p.calls.length, count);
  assert.equal(p.body.querySelector("#sheet")?.hidden, true);
});

test("client bridge handles createView failure, load timeout, bad JSON and resourceStop", () => {
  let now = 1000;
  let tick: (() => void) | null = null;
  let cleared = false;
  let nextView = -1;
  let throwCreate = false;
  const net = new Map<string, Handler[]>();
  const webHandlers = new Map<number, Map<string, Handler>>();
  const serverSent: [string, unknown][] = [];
  const notices: string[] = [];
  const destroyed: number[] = [];

  const context = vm.createContext({
    Date: { now: () => now },
    setInterval: (fn: () => void) => {
      tick = fn;
      return 42;
    },
    clearInterval: (id: number) => {
      if (id === 42) cleared = true;
    },
    JSON,
    String,
    Events: {
      on(name: string, fn: Handler) {
        const list = net.get(name) ?? [];
        list.push(fn);
        net.set(name, list);
      },
      emitServer(name: string, data?: unknown) {
        serverSent.push([name, data]);
      },
    },
    Game: {
      notify(text: string) {
        notices.push(text);
      },
    },
    Web: {
      createView() {
        if (throwCreate) throw new Error("CEF unavailable");
        return nextView;
      },
      on(id: number, name: string, fn: Handler) {
        assert.ok(id >= 0, "Web.on called on invalid view");
        const map = webHandlers.get(id) ?? new Map();
        map.set(name, fn);
        webHandlers.set(id, map);
      },
      emit() {},
      showView() {},
      hideView() {},
      focusView() {},
      destroyView(id: number) {
        destroyed.push(id);
      },
    },
  });

  const compiled = buildSync({
    entryPoints: [join(process.cwd(), "client", "main.ts")],
    bundle: true,
    target: "es2022",
    write: false,
  }).outputFiles[0].text;
  vm.runInContext(compiled, context);
  const trigger = (name: string, payload?: unknown) => {
    for (const fn of net.get(name) ?? []) fn(payload);
  };

  trigger("rq:state", "{bad-json");
  assert.equal(serverSent.length, 0);

  trigger("rq:state", JSON.stringify({ ok: true }));
  assert.deepEqual(serverSent.at(-1), ["rq:close", undefined]);
  assert.equal(notices.at(-1), "Queue menu unavailable.");

  throwCreate = true;
  const sentBeforeThrow = serverSent.length;
  trigger("rq:state", JSON.stringify({ ok: true }));
  assert.equal(serverSent.length, sentBeforeThrow + 1);
  assert.deepEqual(serverSent.at(-1), ["rq:close", undefined]);
  throwCreate = false;

  nextView = 5;
  trigger("rq:state", JSON.stringify({ ok: true }));
  now += 6000;
  assert.ok(tick);
  (tick as () => void)();
  assert.deepEqual(destroyed, [5]);
  assert.deepEqual(serverSent.at(-1), ["rq:close", undefined]);
  assert.equal(notices.at(-1), "Queue menu failed to load.");

  nextView = 6;
  trigger("rq:state", JSON.stringify({ ok: true }));
  trigger("resourceStop", "r-queue-foundations");
  assert.equal(cleared, true);
  assert.deepEqual(destroyed, [5, 6]);
});
