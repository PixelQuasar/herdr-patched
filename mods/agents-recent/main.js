// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, focused, home, hc, exec, run, notify, theme, shared, setShared, setAgentOrder, nextCommand, openOverlay, closeOverlay, props, window, layout } from "herdr";
import { unmountedFor, mountCommand } from "./mounts.js";
import { terminals, panes, spaces } from "./tick-cache.js";
import { blackhole } from "./blackhole.js"; // ANIM-REDRAW:
import { statusMark, needsFill, NEEDS_TEXT } from "./status-marks.js"; // ANIM-REDRAW:
import { at, bar, selectedRow, headerLine } from "./c3-look.js"; // ANIM-REDRAW:

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "recent", label: "Most recent", icon: "clock" },
  { id: "priority", label: "Priority", icon: "circle-check" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const SCOPES = [
  { id: "space", label: "This space", icon: "folder" },
  { id: "all", label: "All spaces", icon: "layers" },
];
const scopeOf = () => SCOPES.find((s) => s.id === shared("agents-recent.scope")) ?? SCOPES[0];
const sortOf = () => SORTS.find((s) => s.id === shared("agents-recent.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.chatSeen = JSON.parse(localStorage.getItem("chatSeen2") ?? "{}") ?? {}; } catch { this.chatSeen = {}; }
    setShared("chat.seen", { ...this.chatSeen });
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    if (!shared("archived.sessions") && localStorage.getItem("archived")) {
      setShared("archived.sessions", this.archived());
      localStorage.removeItem("archived");
    }
    this.migratingPins = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        const u = /^unarchive-(\w+)$/.exec(c ?? "");
        if (u) { this.unarchive(u[1], cx); continue; }
        const m = /^select-(\d)$/.exec(c ?? "");
        const a = m ? this.roots?.[Number(m[1]) - 1] : null;
        if (a) this.open(a);
      }
    });
  }

  // Herdr counts a look only at an agent's own pane, which a chat view hides in another
  // tab: a focused chat counts as looking at its agent, so a done agent seen there is idle.
  chatLooked(list, all) {
    const now = Date.now();
    const f = focused();
    const pane = f?.pane && !f.terminal && window()?.active ? panes().find((p) => p.pane === f.pane) : null;
    if (pane?.mod === "ushi-naruse") {
      const local = (id) => String(id ?? "").split("/").pop();
      let dirty = false;
      for (const x of all) {
        const chat = x.labels?.["ushi.chat"];
        const tab = x.labels?.["chat.tab"];
        if (chat ? local(chat) !== local(pane.pane) : !tab || local(tab) !== local(pane.tab)) continue;
        if (x.address.includes("/") !== pane.pane.includes("/")) continue;
        dirty ||= now - (this.chatSeen[x.address] ?? 0) > 5000;
        this.chatSeen[x.address] = now;
      }
      if (dirty) {
        const live = new Set(all.map((x) => x.address));
        for (const k of Object.keys(this.chatSeen)) if (!live.has(k)) delete this.chatSeen[k];
        localStorage.setItem("chatSeen2", JSON.stringify(this.chatSeen));
        setShared("chat.seen", { ...this.chatSeen });
      }
    }
    return list.map((a) => (a.status === "done" && (this.chatSeen[a.address] ?? 0) >= (a.since ?? Infinity) ? { ...a, status: "idle" } : a));
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  newButton(t, here, kind, tip) {
    return div()
      .id(`ag-new-${kind}`)
      .p(2)
      .rounded(5)
      .opacity(0.75)
      .hover((s) => s.bg(t.hover).opacity(1))
      .on_click((_e, cx) => this.newSession(here, kind, cx))
      .tooltip(tip)
      .child(kind === "opencode" || kind === "codex" ? svg(`my-icons/${kind}.svg`).size(14).text_color(t.foreground) : image(`icons/${kind}.svg`).w(14).h(14));
  }

  remember(a, sid, cwd, chatTab) {
    const tabs = spaces().flatMap((x) => x.tabs ?? []);
    const tabName = (id) => tabs.find((x) => x.id === id)?.name;
    const named = [tabName(chatTab), tabName(a.tab)].find((n) => n && !/^\d+$/.test(n));
    const app = `${a.app ?? ""} ${a.program?.key ?? ""} ${a.program?.name ?? ""}`;
    const kind = /opencode/i.test(app) ? "opencode" : /codex/i.test(app) ? "codex" : /claude/i.test(app) ? "claude" : null;
    if (!kind || !cwd) return;
    const key = Date.now().toString(36);
    const saved = { ...this.archived() };
    saved[key] = { kind, sid, cwd, space: a.space, name: named ?? null, at: Date.now() };
    for (const k of Object.keys(saved).slice(0, -300)) delete saved[k];
    setShared("archived.sessions", saved);
    notify({
      title: "Session archived",
      body: `${named ?? (a.program?.name || kind)} · click to unarchive`,
      level: "info",
      timeout: 10000,
      action: { name: `agents-recent.unarchive-${key}` },
    });
  }

  archived() {
    const v = shared("archived.sessions");
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
    let old = {};
    try { old = JSON.parse(localStorage.getItem("archived") ?? "{}") ?? {}; } catch {}
    return old;
  }

  unarchive(key, cx) {
    const saved = { ...this.archived() };
    const s = saved[key];
    if (!s) return;
    delete saved[key];
    setShared("archived.sessions", saved);
    localStorage.removeItem("archived");
    run("layout.select", { stack: "app-screens", child: "screen-sessions" });
    const here = spaces().some((x) => x.id === s.space) ? s.space : spaces().find((x) => x.active)?.id;
    const resume = s.kind === "claude" && /^[0-9a-f-]{8,}$/i.test(s.sid ?? "") ? `claude --resume ${s.sid}`
      : s.kind === "codex" ? "codex --no-daemon resume --last"
      : s.kind === "opencode" ? "opencode --continue" : null;
    if (resume) this.newSession(here, s.kind, cx, { folder: s.cwd, command: resume, name: s.name });
  }

  /** The folder a space is bound to: one chosen in its menu (shared "space.folders"), else where it was made. */
  spaceFolder(space) {
    return (space && shared("space.folders")?.[space.id]) || space?.folder || "";
  }

  newSession(here, kind, cx, restore = null) {
    const space = spaces().find((x) => x.id === here);
    const machine = space?.machine ?? null;
    const local = (id) => String(id).split("/").pop();
    const cwd = this.spaceFolder(space).replace(/\/+$/, "");
    const folder = restore?.folder ?? (machine ? cwd || null
      : kind === "claude" && (!cwd || cwd === home()) ? `${home()}/chats` : cwd || home());
    const name = restore?.name ? { name: restore.name } : {};
    cx.spawn(async (cx) => {
      const gone = machine ? null : await unmountedFor(folder).catch(() => null);
      if (gone) {
        notify({ title: `${gone.root.replace(home(), "~")} is not mounted`, body: `No new session there until it is: ${mountCommand(gone)}`, level: "error", timeout: 15000 });
        return;
      }
      if (kind === "opencode") {
        run("tab.new", { ...(here ? { space: here } : {}), ...name, ...(folder ? { folder } : {}), argv: restore ? ["sh", "-c", `exec ${restore.command}`] : [kind] });
        return;
      }
      const id = `chat-${Date.now().toString(16)}${Math.floor(Math.random() * 4096).toString(16)}`;
      const r = await hc(["run", "--bg", "--json", "--no-parent", "--no-notify", ...(machine ? ["--on", machine] : []), ...(folder ? ["--cwd", folder] : []), "--label", `ushi.id=${id}`]);
      let addr = null;
      try { addr = JSON.parse(r.stdout).address; } catch {}
      if (!addr) return;
      await hc(["send", addr, restore?.command ?? (kind === "codex" ? "codex --no-daemon" : kind)]);
      const before = new Set(panes().map((p) => p.pane));
      run("tab.new", { ...(here ? { space: here } : {}), ...name, mod: "ushi-naruse", props: { terminal: addr, id } });
      let chat = null;
      for (let i = 0; i < 50 && !chat; i++) {
        await cx.sleep(100);
        chat = panes().find((p) => p.mod === "ushi-naruse" && !before.has(p.pane));
      }
      if (!chat) return;
      const tab = "tb" + Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
      await hc(["label", addr, `ushi.chat=${local(chat.pane)}`, `chat.tab=${local(chat.tab)}`, `herdr.space=${local(here)}`, `herdr.tab=${tab}`]);
      const shown = machine ? `${machine}/${tab}` : tab;
      for (let i = 0; i < 30; i++) {
        await cx.sleep(100);
        if (spaces().some((x) => x.tabs?.some((t) => t.id === shown))) { run("tab.settle", { id: shown }); break; }
      }
    });
  }

  plainAgents(reported) {
    const have = new Set(reported.map((a) => a.address));
    const all = panes();
    const names = new Map(spaces().map((x) => [x.id, x.name]));
    const tabSpace = new Map(spaces().flatMap((x) => (x.tabs ?? []).map((t) => [t.id, x.id])));
    return terminals()
      .filter((x) => x.state === "live" && !have.has(x.address) && /opencode/i.test(`${x.program?.key ?? ""} ${x.program?.name ?? ""}`))
      .map((x) => {
        const pane = all.find((p) => p.terminal === x.address);
        const tab = pane?.tab ?? x.labels?.["herdr.tab"] ?? null;
        const space = tabSpace.get(tab) ?? x.labels?.["herdr.space"] ?? null;
        return {
          address: x.address, status: "idle", app: "opencode", program: { ...x.program, name: x.program?.name || "OpenCode", icon: "my-icons/opencode.svg", tint: true }, pane: pane?.pane ?? null,
          tab, space, space_name: names.get(space) ?? "", focused: Boolean(pane?.focused), pinned: Boolean(x.labels?.["herdr.pinned"]),
          title: x.title ?? "", seq: Number(x.created_ms ?? 0),
        };
      });
  }

  isSelected(a) {
    if (a.focused) return true;
    const tab = spaces().find((x) => x.active)?.tabs?.find((x) => x.active)?.id;
    if (!tab) return false;
    const chatTab = this.chatTabs?.get(a.address);
    return chatTab ? chatTab === tab : a.tab === tab;
  }

  sessionOf(a) {
    return terminals().find((x) => x.address === a.address)?.labels?.["claude.session"] ?? null;
  }

  endButton(t, a, remove) {
    return div()
      .id(`${remove ? "del" : "arc"}-${a.address}`)
      .flex_none()
      .p(2)
      .rounded(4)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(remove ? t.blocked : t.foreground))
      .tooltip(remove ? "Delete: end it and move the conversation to the Trash" : "Archive: end it, keep the conversation (claude --resume)")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.hovered = null;
        this.endSession(a, remove, cx);
      })
      .child(svg(`mods/workspace-chrome/${remove ? "x" : "archive"}.svg`).size(13));
  }

  endSession(a, remove, cx) {
    const sid = this.sessionOf(a);
    const cwd = terminals().find((x) => x.address === a.address)?.cwd ?? "";
    const chatTab = this.chatTabs?.get(a.address);
    if (!remove) this.remember(a, sid, cwd, chatTab);
    cx.spawn(async (cx) => {
      if (chatTab) run("tab.close", { id: chatTab, confirmed: true });
      run("terminal.kill", { terminal: a.address });
      if (!remove || !/^[0-9a-f-]{8,}$/i.test(sid ?? "")) return;
      const dir = `${home()}/.claude/projects/${cwd.replace(/[^A-Za-z0-9]/g, "-")}`;
      await exec("sh", ["-c", 'f="$1/$2.jsonl"; [ -f "$f" ] && mv -f "$f" "$HOME/.Trash/claude-$2.jsonl"; true', "sh", dir, sid]).catch(() => {});
    });
    cx.notify();
  }

  open(a) {
    const chatTab = this.chatTabs?.get(a.address);
    if (chatTab) run("tab.select", { id: chatTab });
    else run("pane.focus", { pane: a.pane });
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort sessions"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents-recent.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))))
      .child(div().px(8).pt(10).pb(6).text_size(11).text_color(t.dim).child("Show"))
      .children(SCOPES.map((s) => h_flex()
        .id(`scope-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents-recent.scope", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === scopeOf().id, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  /** Opens a sub-agent without a pane in a chat-view tab in its root's space; a plain terminal as a terminal tab. */
  openChat(k, root, cx) {
    const agent = k.program?.agent || /claude|codex|opencode/i.test(`${k.program?.key ?? ""} ${k.program?.name ?? ""}`);
    if (!agent) {
      if (root?.space) run("space.select", { id: root.space });
      run("terminal.keep", { terminal: k.address, place: "tab" });
      return;
    }
    if (this.opening === k.address) return;
    this.opening = k.address;
    const local = (id) => String(id ?? "").split("/").pop();
    const space = root?.space ?? spaces().find((x) => x.active)?.id;
    cx.spawn(async (cx) => {
      const before = new Set(panes().map((p) => p.pane));
      const id = `chat-${Date.now().toString(16)}${Math.floor(Math.random() * 4096).toString(16)}`;
      run("tab.new", { ...(space ? { space } : {}), name: k.name || k.template || "sub-agent", mod: "ushi-naruse", props: { terminal: k.address, id } });
      let chat = null;
      for (let i = 0; i < 50 && !chat; i++) {
        await cx.sleep(100);
        chat = panes().find((p) => p.mod === "ushi-naruse" && !before.has(p.pane));
      }
      if (chat) await hc(["label", k.address, `ushi.chat=${local(chat.pane)}`, `chat.tab=${local(chat.tab)}`]).catch(() => {});
      else this.peek(k.address);
      this.opening = null;
      cx.notify();
    });
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact, root) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown || this.isSelected(k);
    return h_flex()
      .id(`sub-${k.address}`)
      .w_full()
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .border_1()
      .border_color(t.accent + "00")
      .when(on, (el) => selectedRow(el, 8)) // ANIM-REDRAW:
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => (this.chatTabs?.get(k.address) ? run("tab.select", { id: this.chatTabs.get(k.address) }) : this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.openChat(k, root, cx)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return blackhole(12).mx(1);
    if (a.status === "blocked" && compact) return statusMark("blocked", 12).mx(1); // ANIM-REDRAW:
    if (a.status === "blocked") return div().flex_none().relative().px(6).h(18).text_size(10.5).font_semibold().text_color(NEEDS_TEXT).flex().items_center().child(needsFill(18, 5)).child(div().relative().child("Needs you")); // ANIM-REDRAW:
    // Idle and done: gradient marks (status-marks.js).
    if (a.status === "idle" || a.status === "done") return statusMark(a.status, 12).mx(1); // ANIM-REDRAW:
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    const collapsed = narrow();
    const sort = sortOf();
    const all = terminals();
    let list = this.chatLooked([...agents(), ...this.plainAgents(agents())], all);
    const here = spaces().find((s) => s.active)?.id;
    if (scopeOf().id === "space" && here) list = list.filter((a) => a.space === here);
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    const byRecent = sort.id === "recent";
    const onMachine = (address, id) => (id && address.includes("/") && !id.includes("/") ? `${address.split("/")[0]}/${id}` : id);
    this.chatTabs = new Map(all.map((x) => [x.address, onMachine(x.address, x.labels?.["chat.tab"])]).filter(([, v]) => v));
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = kidStatus(k, this.listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => kidRank(s.t)))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byRecent) list = [...list].sort((x, y) => this.since(y) - this.since(x) || y.seq - x.seq);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    this.roots = list;
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority, a))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      const chatTab = tabs.get(this.chatTabs.get(a.address));
      if (chatTab && !/^\d+$/.test(chatTab.name)) return [a.address, chatTab.name];
      const oc = /^OC \| (.+)/.exec(clean(a.title))?.[1]?.trim();
      if (a.app === "opencode" && (!tab || /^\d+$/.test(tab.name))) return [a.address, oc && !/^new session\b/i.test(oc) ? oc : "OpenCode"];
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(6)
          .flex_none()
          .items_center()
          .gap(4)
          .when(this.isSelected(a), (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const titled = more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      const name = byRecent ? titled : full ? a.space_name || label(a) : titled;
      return h_flex()
        .id(`ag-${a.address}`)
        .w_full()
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .border_1()
        .border_color(t.accent + "00")
        .when(this.isSelected(a), (el) => selectedRow(el, 8)) // ANIM-REDRAW:
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => this.open(a))
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(full && more ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name))
          .when(full && Boolean(more), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin).child(this.endButton(t, a, false)))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, a, byPriority && !isPinned));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byRecent ? "recent" : byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .w_full()
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .relative().child(div().absolute().left(0).right(0).bottom(-3).h(1).child(bar(90, "99", true))) // ANIM-REDRAW:
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(g.status === "blocked" ? NEEDS_TEXT : t[g.status] ?? t.dim).child(g.label)) // ANIM-REDRAW:
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => (g.id === "recent" ? g.members.flatMap(withKids) : [header(g), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]));

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .relative().child(headerLine(16)) // ANIM-REDRAW:
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Sessions"))
            .child(h_flex().gap(10).items_center()
              .child(this.newButton(t, here, "claude", "New Claude session"))
              .child(this.newButton(t, here, "codex", "New Codex session"))
              .child(this.newButton(t, here, "opencode", "New OpenCode session"))
              .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "agents-recent", kind: "popup", width: 200, height: 270, props: { sortMenu: true } }))
                .tooltip(`Sort sessions: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            )),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child(scopeOf().id === "space" ? "No sessions in this space yet. Click + to start one." : "No sessions yet. Click + to start one.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
