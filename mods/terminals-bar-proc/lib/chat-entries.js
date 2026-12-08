// Chat sessions from the + menus (spec 008): which "New … chat" entries a menu
// offers, and which agents started for a chat pane should end. Pure: the mods
// gather what the host knows (platform, knownAgents(), a python3 check, terminals,
// panes) and pass it in.

// The agents naruse's chat can draw, by programs.json key, in menu order.
export const CHAT_AGENTS = ["claude", "codex"];

// The label on an agent started for a chat pane: its value is that pane's id. The agent
// ends when that pane closes.
export const CHAT_LABEL = "hm.chat";

// The label on every agent a chat pane shows (new or opened as chat): that pane's id.
// Mods use it to treat the chat as the agent (follow, the agents list, the × button);
// a mod pane's props don't carry its own pane id, so the opener sets it.
export const OWNER_LABEL = "ushi.chat";

// The label naming an agent for its chats in every window (addresses differ between
// windows); the chat's props carry the same id.
export const ID_LABEL = "ushi.id";

/**
 * A chat's terminal address in this window (spec 031). Mod props are stored as the
 * opening window wrote them, and each machine names the others its own way: the Mac
 * calls njv-cachyos's default core "njv-cachyos-default", njv-cachyos's own window has
 * that terminal as a bare "t48". An address that is one of this window's terminals
 * (`here`) is kept; else it is read as written by the window of the machine the
 * chat's space is on (`spaceMachine`, null: this computer, with machine list `theirs`)
 * and mapped by core ids, which every machine shares: `ours` is this window's machine
 * list ({ name, id }) and `ownCore` this computer's core id. Null when it can't be.
 */
export function addressHere(address, { here = [], spaceMachine = null, theirs = null, ours = [], ownCore = null } = {}) {
  if (!address) return null;
  const a = String(address);
  if (here.includes(a)) return a;
  const cut = a.lastIndexOf("/");
  const machine = cut < 0 ? null : a.slice(0, cut), id = a.slice(cut + 1);
  if (!id) return null;
  const coreOf = (list, name) => (list ?? []).find((m) => m?.name === name)?.id ?? null;
  // The core the terminal is on, in the writer's terms.
  const writerCore = spaceMachine == null ? ownCore : coreOf(ours, spaceMachine);
  const core = machine == null ? writerCore : coreOf(spaceMachine == null ? ours : theirs, machine);
  if (!core) return null;
  if (core === ownCore) return id;
  const name = (ours ?? []).find((m) => m?.id === core)?.name;
  return name ? `${name}/${id}` : null;
}

/**
 * A chat's terminal in this window when the window that wrote its address is unknown
 * (a chat can't tell its own pane, so not its space, while its terminal is unknown):
 * each machine this window knows, as `writers` ({ spaceMachine, theirs }), is tried
 * (addressHere); the interpretation used is the one that is a live agent here
 * (`agents`, this window's addresses). The address as written wins when it is one of
 * this window's terminals (`here`). Null when none or several fit.
 */
export function findAddress(address, { here = [], agents = [], writers = [], ours = [], ownCore = null } = {}) {
  if (!address) return null;
  if (here.includes(String(address))) return String(address);
  const fits = new Set();
  for (const w of writers) {
    const got = addressHere(address, { here: [], spaceMachine: w.spaceMachine, theirs: w.theirs, ours, ownCore });
    if (got && agents.includes(got)) fits.add(got);
  }
  return fits.size === 1 ? [...fits][0] : null;
}

/** A new id for ID_LABEL. */
export const newChatId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/**
 * An id without its machine part: "njv-cachyos-default/p7" and "p7" are one pane, named
 * from another computer's window and from its own. Labels hold, and comparisons use,
 * this form, so every window reads them alike.
 */
export const localId = (id) => (id == null ? null : String(id).slice(String(id).lastIndexOf("/") + 1));

/**
 * The system a machine runs, from what two probes printed: `uname` ({ code, stdout }
 * of `sh -c "uname -s"`, or null when sh couldn't start) and `ps` (of PowerShell
 * printing "win", tried when there's no sh). "macos", "linux", "windows" or null.
 */
export function platformFrom(uname, ps) {
  if (uname?.code === 0) return /darwin/i.test(uname.stdout ?? "") ? "macos" : /\S/.test(uname.stdout ?? "") ? "linux" : null;
  return ps?.code === 0 && /win/.test(ps.stdout ?? "") ? "windows" : null;
}

/**
 * The system machine `on` runs (null: this computer, `local`), asked once per machine:
 * `exec` is herdr's. A window on one system can show agents on another (spec 014).
 */
const kinds = new Map();
export async function platformOf(on, exec, local) {
  if (!on) return local;
  if (kinds.has(on)) return kinds.get(on);
  const uname = await exec("sh", ["-c", "uname -s"], { on, timeout: 5000 }).catch(() => null);
  const ps = uname?.code === 0 ? null
    : await exec("powershell", ["-NoProfile", "-Command", "'win'"], { on, timeout: 8000 }).catch(() => null);
  const kind = platformFrom(uname, ps);
  if (kind) kinds.set(on, kind);
  return kind;
}

/**
 * The chat entries for a machine: [{ key, label, run }], empty where the chat can't
 * run (macOS or Linux without python3, or neither agent installed there). Windows
 * runs the chat's helpers with PowerShell, which it always has (spec 014); only
 * Claude Code there, the Codex bridge isn't ported.
 * `agents`: knownAgents() for that machine.
 */
export function chatEntries({ platform, python, agents }) {
  if (!platform || (platform !== "windows" && !python)) return [];
  const list = Array.isArray(agents) ? agents : [];
  return CHAT_AGENTS.filter((key) => platform !== "windows" || key === "claude")
    .map((key) => list.find((a) => a?.key === key && a.installed && a.run?.length))
    .filter(Boolean)
    .map((a) => ({ key: a.key, label: `New ${a.name} chat`, run: a.run }));
}

/**
 * The agents whose chat pane is gone, to end now: [address]. Only a pane seen
 * since this copy started counts (`seen`, a Set the caller keeps, which this
 * updates): a pane restored under another id after an app restart never ends its
 * agent. A pane must then be missing for `grace` ms (a reload can list panes
 * late), tracked in `missing` (a Map the caller keeps: address → first time seen
 * missing). With no panes at all listed nothing is decided.
 */
export function strayChats(terminals, paneIds, missing, now, grace = 3000, seen = new Set()) {
  const owners = (terminals ?? []).map((t) => ({ address: t?.address, owner: localId(t?.labels?.[CHAT_LABEL]), live: t?.state === "live" }));
  return gone(owners, (paneIds ?? []).map(localId), missing, now, grace, seen, (paneIds ?? []).length > 0).map((o) => o.address);
}

// The label naruse's chat puts on an agent terminal it hid ("Hide terminal"): the
// chat's tab id on the terminal's machine. The terminal then sits in a settled tab.
export const HIDDEN_LABEL = "chat.tab";

/**
 * Hidden agent terminals whose chat was closed, to show again: [{ address, tab }]
 * (`tab`: the settled tab holding the terminal, as panes() names tabs). `chatTabs`:
 * the tabs holding a chat now, as panes() names them ("<machine>/<id>" elsewhere).
 * Same waiting rules as strayChats; `listed` false (no panes listed yet) decides nothing.
 */
export function orphanedHidden(terminals, chatTabs, missing, now, grace = 3000, seen = new Set(), listed = true) {
  const owners = (terminals ?? []).map((t) => {
    const at = t?.address ?? "";
    const m = at.includes("/") ? at.slice(0, at.indexOf("/")) + "/" : "";
    const home = t?.labels?.[HIDDEN_LABEL], tab = t?.labels?.["herdr.tab"];
    return { address: at, owner: home ? m + home : null, tab: tab ? m + tab : null, live: t?.state === "live" };
  });
  return gone(owners.filter((o) => o.tab && o.tab !== o.owner), chatTabs, missing, now, grace, seen, listed)
    .map(({ address, tab }) => ({ address, tab }));
}

/**
 * Hidden agent terminals' tabs this window shows as ordinary tabs, to settle: the app
 * keeps "settled" per window, so a chat that hid its terminal in another window left
 * the tab showing here. `tabs`: this window's tabs ({ id, settled, active }), ids as
 * panes() names them; `chatTabs`: the tabs holding a chat. A tab that's shown, or
 * whose chat is gone (orphanedHidden's case), is left alone.
 */
export function toSettle(terminals, chatTabs, tabs) {
  const chats = new Set(chatTabs);
  const byId = new Map((tabs ?? []).map((t) => [t.id, t]));
  const out = [];
  for (const t of terminals ?? []) {
    const at = t?.address ?? "";
    const m = at.includes("/") ? at.slice(0, at.indexOf("/")) + "/" : "";
    const home = t?.labels?.[HIDDEN_LABEL], tab = t?.labels?.["herdr.tab"];
    if (t?.state !== "live" || !home || !tab || home === tab || !chats.has(m + home)) continue;
    const info = byId.get(m + tab);
    if (info && !info.settled && !info.active && !out.includes(info.id)) out.push(info.id);
  }
  return out;
}

/**
 * Hidden agent terminals' tabs to rename after their chat's tab: [{ id, name }]. A
 * tab made to hide a terminal only has a number, which showed when it came back.
 * Only a chat tab with a name of its own (not a number) is copied.
 */
export function toRename(terminals, tabs) {
  const byId = new Map((tabs ?? []).map((t) => [t.id, t]));
  const out = [];
  for (const t of terminals ?? []) {
    const at = t?.address ?? "";
    const m = at.includes("/") ? at.slice(0, at.indexOf("/")) + "/" : "";
    const home = t?.labels?.[HIDDEN_LABEL], tab = t?.labels?.["herdr.tab"];
    if (t?.state !== "live" || !home || !tab || home === tab) continue;
    const chat = byId.get(m + home), hidden = byId.get(m + tab);
    if (!chat || !hidden || /^\d+$/.test(chat.name ?? "") || !chat.name || hidden.name === chat.name) continue;
    out.push({ id: hidden.id, name: chat.name });
  }
  return out;
}

/**
 * The agent terminals to keep when tab `tab` is closed: [address]. A tab holding a chat
 * also holds its agent's terminal after Show terminal; closing the tab would end that
 * session. `panes`: panes() (with `program`); `terminals`: terminals(). Kept: a
 * terminal pane in the tab whose agent a chat there shows (OWNER_LABEL names a chat
 * pane in the tab), or, for a chat from before that label, any Claude Code or Codex
 * terminal in a tab with a chat.
 */
export function agentsToKeep(tab, panes, terminals) {
  const here = (panes ?? []).filter((p) => p.tab === tab);
  const chats = new Set(here.filter((p) => p.mod === "ushi-naruse").map((p) => localId(p.pane)));
  if (!chats.size) return [];
  const byAddr = new Map((terminals ?? []).map((t) => [t.address, t]));
  return here.filter((p) => p.terminal).filter((p) => {
    const owner = localId(byAddr.get(p.terminal)?.labels?.[OWNER_LABEL]);
    if (owner) return chats.has(owner);
    return CHAT_AGENTS.includes(p.program?.key);
  }).map((p) => p.terminal);
}

/**
 * The tab to show before tab `id` closes: the nearest one to its right that isn't
 * settled, else to its left; null if none. The app picks a neighbour itself when the
 * shown tab closes, settled or not, so a chat's hidden terminal flashed up.
 */
export function visibleNeighbour(tabs, id) {
  const list = tabs ?? [];
  const i = list.findIndex((t) => t.id === id);
  if (i < 0) return null;
  for (let k = i + 1; k < list.length; k++) if (!list[k].settled) return list[k].id;
  for (let k = i - 1; k >= 0; k--) if (!list[k].settled) return list[k].id;
  return null;
}

// Where the tab bar keeps each space's shown tabs, latest first (shared(), this
// window's): { [space id]: [tab id, ...] }.
export const SHOWN_KEY = "terminals-bar.shown";

/** History `history` (tab ids, latest first) with `id` first, kept to ids in `open`, at most `cap`. */
export function noteShown(history, id, open, cap = 30) {
  return [id, ...(history ?? []).filter((x) => x !== id && (!open || open.has(x)))].slice(0, cap);
}

/**
 * The tab to show when the shown tab `id` closes: the last one shown before it
 * (`history`, latest first) that is still open and not settled, as a browser goes
 * back to the tab it came from; else a visible neighbour; null if none.
 */
export function returnTab(tabs, id, history) {
  const open = new Map((tabs ?? []).map((t) => [t.id, t]));
  return (history ?? []).find((x) => x !== id && open.has(x) && !open.get(x).settled) ?? visibleNeighbour(tabs, id);
}

// The items whose owner (a pane or tab id) was seen in this run and has now been
// missing for `grace` ms. `missing`: address → first time seen missing. Nothing is
// decided unless `listed` (the host listed its panes).
function gone(items, present, missing, now, grace, seen, listed) {
  const here = new Set(present);
  const out = [];
  const tracked = new Set();
  if (!listed) return out;
  for (const p of here) seen.add(p);
  for (const it of items) {
    if (!it.owner || !it.live || !seen.has(it.owner)) continue;
    tracked.add(it.address);
    if (here.has(it.owner)) { missing.delete(it.address); continue; }
    const since = missing.get(it.address);
    if (since === undefined) missing.set(it.address, now);
    else if (now - since >= grace) { out.push(it); missing.delete(it.address); }
  }
  for (const a of [...missing.keys()]) if (!tracked.has(a)) missing.delete(a);
  return out;
}

const AGENT_NAMES = { claude: "Claude Code", codex: "Codex" };

/**
 * The chat agents a machine's shell found, from agentLookup's "<key>\t<path>" lines (an
 * empty path: not found): { claude: "/opt/homebrew/bin/claude" }, absolute paths only.
 * On Windows (`platform` "windows") a found agent is run by its name ({ claude: "claude" }):
 * there it's usually an npm .cmd shim, which the shell finds by name, and a path with
 * spaces would split when the command is joined into a line.
 */
export function parseAgentLookup(text, platform = null) {
  const out = {};
  const win = platform === "windows";
  for (const line of String(text ?? "").split("\n")) {
    const [key, raw] = line.split("\t");
    const path = raw?.trim() ?? "";
    if (!CHAT_AGENTS.includes(key)) continue;
    if (win ? /^([A-Za-z]:\\|\\\\)\S/.test(path) : /^\/\S/.test(path)) out[key] = win ? key : path;
  }
  return out;
}

/**
 * knownAgents()' list with the chat agents a machine's shell found (`found`, from
 * parseAgentLookup) marked installed and run as found. The app asks another machine
 * with the environment its core started with, which on macOS lacks Homebrew's folder,
 * and with this window's programs.json, whose `run` may name a program only this machine
 * has (njv-cachyos runs claude as "claude-max"): either way the agent was missing from
 * the menus.
 */
export function withLoginAgents(list, found) {
  const out = (Array.isArray(list) ? list : []).map((a) => {
    const path = found?.[a?.key];
    return path && !(a.installed && a.run?.length) ? { ...a, installed: true, run: [path] } : a;
  });
  for (const key of CHAT_AGENTS) {
    if (!found?.[key] || out.some((a) => a?.key === key)) continue;
    out.push({ key, name: AGENT_NAMES[key], icon: null, tint: false, tile: null, color: null, shell: false, agent: true, installed: true, run: [found[key]] });
  }
  return out;
}

/**
 * sh: prints "<key>\t<path>" for each chat agent as the machine's login shell finds it,
 * for parseAgentLookup: the login shell, then the interactive one (zsh users often set
 * PATH in .zshrc, as for Homebrew on njv-mbp-m1). Only a line that is a path counts, so
 * an interactive shell's greeting can't get in. Run with exec("sh", ["-c", AGENT_LOOKUP], { on }).
 */
export const AGENT_LOOKUP = 'login=$SHELL; [ -n "$login" ] || login=/bin/sh; for p in claude codex; do w=$("$login" -lc "command -v $p" 2>/dev/null | grep "^/" | tail -n 1); [ -n "$w" ] || w=$("$login" -lic "command -v $p" 2>/dev/null </dev/null | grep "^/" | tail -n 1); printf "%s\\t%s\\n" "$p" "$w"; done';

/**
 * PowerShell: AGENT_LOOKUP for a Windows machine (no sh there): "<key>\t<path>" for each
 * chat agent Get-Command finds as a program (.exe, .cmd, .bat). No double quotes, which
 * PowerShell 5.1 can lose from a native argument.
 */
export const AGENT_LOOKUP_PS = "foreach($p in 'claude','codex'){ $c = Get-Command $p -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -match '[.](exe|cmd|bat)$' } | Select-Object -First 1; [Console]::Out.Write($p + [char]9 + $c.Source + [char]10) }";

/** The program and arguments that look the chat agents up on a machine running `platform`. */
export const agentLookup = (platform) => (platform === "windows"
  ? { command: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", AGENT_LOOKUP_PS] }
  : { command: "sh", args: ["-c", AGENT_LOOKUP] });

/** True when `list` (knownAgents()) has a chat agent installed. */
export const hasChatAgent = (list) => (Array.isArray(list) ? list : []).some((a) => CHAT_AGENTS.includes(a?.key) && a.installed && a.run?.length);
