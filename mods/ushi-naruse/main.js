// A chat view of an agent terminal (Claude Code or Codex): its session log
// rendered as markdown with images, and a composer that types into it.
// Opened as a dialog (mod.open:chat, Cmd+N) it is the New chat form: it starts
// the agent in a new space and opens a chat pane there, zoomed over the
// agent's terminal, with props { terminal, started: true }.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, TextView, TextareaState, Textarea, Popover, InputState, Input, ScrollHandle } from "gpui-base";
import {
  exec, hc, run, props, theme, settings, appHome, home,
  watchFolder, nextCommand, pickFolder, shared, setShared, closeOverlay, machines, openOverlay, notify,
  window as appWindow,
} from "herdr";
import { terminals, panes, spaces } from "./tick-cache.js";
import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { createHash } from "crypto";
import { Transcript, summarize } from "./parse.js";
import { subagentProgress, stopMessage, lastLines, elapsed } from "./lib/chat-tasks.js";
import { contextMeter } from "./lib/chat-context.js";
import { MERMAID_SH, MERMAID_WINDOWS, mermaidTheme, mermaidFailure } from "./lib/mermaid.js";
import { powershell, win } from "./lib/powershell.js";
import { markdownHead, markdownBody, htmlRows, htmlPage, proofread, exportSlug, exportFolderName, mermaidSources, expandHome, cleanName, PLACE_SH, PLACE_WINDOWS } from "./lib/chat-export.js";
import { PRINT_SH, PRINT_WINDOWS } from "./lib/html-pdf.js";
import { openInViewer, viewerKey } from "./lib/open.js";
import { parseDiff } from "./lib/diff.js";
import { plainText, quote, commandOf, menuFor, keepLineBreaks, joinLines, sentHistory, recallStep, panelLinks, linkBareUrls, literalMarkdown, plainSpaces } from "./lib/chat-text.js";
import { Tail, TAIL_BYTES, locate, agentKind, machineOf, subagentLog, onAgent } from "./source.js";
import { catalog, launchArgv, modelName, switchModel, setAdvisor } from "./models.js";
import { emojify, PICKER, emojiMatches } from "./emoji.js";
import { parsePrompt, choose, menuAtBottom, withCall } from "./prompt.js";
import { InputGlow, toggleGlow, GLOW_RADIUS } from "./lib/chat-glow.js"; // ANIM-REDRAW:
import { gradFill, gradRing, bar, userBubble, ON_GRADIENT } from "./lib/c3-look.js"; // ANIM-REDRAW:
import { loadCommands, matchCommands } from "./commands.js";
import { askSide, sessionOf, control, listSessions, askCodexSide, codexCalls } from "./sdk.js";
import { copyText, pasteImage, openFile, pickFiles, imageSize } from "./platform.js";
import { unmountedFor, mountCommand } from "./lib/mounts.js";
import { ImageViewer, isLocalImage, localPath } from "./lib/image-viewer.js";
import { loadDraft, saveDraft } from "./lib/drafts.js";
import { splitImages, articleImages, articleSize } from "./lib/article-images.js";
import { live, textFromRaw, flat, spinnerVerb, runMatches } from "./stream.js";
import { herdr, chatTab, away, hide, show, adopt, waitWith } from "./backstage.js";
import { findAddress, ID_LABEL, newChatId } from "./lib/chat-entries.js";
import { LiveReply, liveRow } from "./lib/live-reply.js";

const ASK_FIRST = "Answer the question above first.";
// A question's choice that takes your own text (Claude Code: "Type something.").
const OWN_ANSWER = /^type something\.?$/i;

const CACHE = "data/ushi-naruse";
// herdr-mods (spec 027): on the agent, the title the chat last named its tab (that tab
// is still the chat's to rename while it bears it).
const TAB_TITLE = "ushi.tab-title";
// Claude Code's login ran out: it reports "blocked", but its input line works.
const AUTH_LOST = /Please run \/login|Once fixed, resend your message/;
// The Claude session's effort, "<session>:<effort>": /effort may be past the log window read.
const EFFORT_LABEL = "ushi.effort";
// Tool calls: the folded line and each call's name (upstream 12), and their output (upstream 11.5).
const TOOL_TEXT = 11;
const TOOL_OUTPUT = 10;
// The conversation's column. Upstream keeps it to 900 px, centered, as the Claude app
// does; ushi-naruse fills the pane (the side margin stays 18 px).
const COLUMN = 100000;
const EXTRA_RIGHT = 80;
// ushi-naruse: text size. Upstream's sizes are drawn around a 13 px body; the chat
// scales them all so its body matches the terminals' font size (settings().font_size,
// px at zoom 1), or the size chosen with A−/A+ in its header (shared by every chat,
// kept: "ushi-naruse.fontSize"). SCALE is set at the top of each render.
const BASE_TEXT = 13;
const FONT_KEY = "ushi-naruse.fontSize";
// ushi-naruse: each chat's header, by pane, for nested-tabs to draw in the pane's own
// header row; nested-tabs lists the panes it draws so ("nested-tabs.folded"), and those
// chats leave out their own title row.
const HEADS_KEY = "ushi-naruse.heads";
const FOLDED_KEY = "nested-tabs.folded";
const FONT_MIN = 9, FONT_MAX = 32;
let SCALE = 1;
// (Not "fs": that name is the file system import above.)
const tsz = (n) => Math.round(n * SCALE * 10) / 10;
const termFont = () => Number(settings()?.font_size) || BASE_TEXT;
const chatFont = () => Number(shared(FONT_KEY)) || termFont();
const PAGE = 30;
// A live reply shorter than this (flat) matches a logged one only whole.
const SHORT = 24;
// The most of a log Load earlier reads (spec 032).
const MAX_WINDOW = 64 * 1024 * 1024;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic)$/i;
const AGENTS = { claude: "Claude Code", codex: "Codex" };
const TYPE_FRAME_MS = 40;
const TYPE_CATCH_UP_FRAMES = 9;
const TYPE_FRESH_TAIL = 240;

const sleep = (cx, ms) => new Promise((r) => cx.timer.after(ms, () => r()));
const hash = (s) => createHash("sha1").update(s).digest("hex").slice(0, 16);
const shellEscape = (p) => p.replace(/([ \\'"()&;$`!*?[\]{}<>|#~])/g, "\\$1");
const localId = (id) => id?.split("/").pop();
const tilde = (p) => (p?.startsWith(home()) ? "~" + p.slice(home().length) : p);

// The shown space: where a new chat starts by default.
const activeSpace = () => spaces().find((s) => s.active) ?? null;

// Makes a space running the agent, opens a chat pane beside its terminal and
// zooms the chat over it. One shell run, because showing the new space closes
// the New chat dialog, and a closed dialog's unfinished tasks are cancelled.
// ushi-naruse: a new chat's space: the agent's terminal, the chat split beside it
// and zoomed. Through the app's CLI (backstage.herdr), in order, on every system.
// herdr-mods (spec 031): the agent's ushi.id label, set now if it has none, so a chat
// opened on it finds it in every window (props carry the same id), as nested tabs do.
async function chatIdFor(address) {
  const have = terminals().find((t) => t.address === address)?.labels?.[ID_LABEL];
  if (have) return have;
  const id = newChatId();
  const r = await hc(["label", address, `${ID_LABEL}=${id}`]).catch(() => null);
  return r?.code === 0 ? id : null;
}

async function newSpace(spec, chatProps) {
  const out = await herdr("space.new", spec);
  const term = out?.terminal;
  if (!term) throw new Error("Couldn't start the chat: no terminal");
  await herdr("pane.focus", { terminal: term });
  const id = await chatIdFor(term);
  const split = await herdr("pane.split", { direction: "right", mod: "ushi-naruse", props: { ...chatProps, terminal: term, ...(id ? { id } : {}) } });
  if (split?.pane) await herdr("pane.zoom", { pane: split.pane }).catch(() => {});
  return term;
}


// Claude Code's permission modes, in its shift+tab order, and how its footer names them.
const MODES = [
  { id: "default", label: "Ask before edits", desc: "Claude asks before changing files or running commands" },
  { id: "acceptEdits", label: "Accept edits", desc: "Edits go through; other actions still ask" },
  { id: "plan", label: "Plan mode", desc: "Claude plans and reads, and changes nothing" },
  { id: "auto", label: "Auto mode", desc: "Claude decides what's safe to run without asking" },
  { id: "bypassPermissions", label: "Bypass permissions", desc: "Nothing asks first" },
];
// Codex's /permissions presets, with the names older versions gave them.
const CODEX_MODES = [
  { id: "ask", label: "Ask for approval", desc: "Works in this folder; asks for the internet or anything outside it", match: /^(Ask for approval|Default|Auto)\b/ },
  { id: "auto", label: "Approve for me", desc: "Only asks for actions that look unsafe", match: /^Approve for me\b/ },
  { id: "full", label: "Full Access", desc: "Edits anywhere and uses the internet without asking", match: /^Full Access\b/ },
  { id: "read", label: "Read Only", desc: "Reads files; asks before any edit or the internet", match: /^Read Only\b/ },
];
const modesOf = (kind) => (kind === "codex" ? CODEX_MODES : MODES);
// Shortcuts: ⌘ on macOS, Ctrl on Linux and Windows.
const MAC = (() => { try { return appWindow().platform === "macos"; } catch { return true; } })();
// ushi-naruse (spec 014): this window's own commands on Windows, where there's no sh.
const WINDOWS = (() => { try { return appWindow().platform === "windows"; } catch { return false; } })();
const ps = (script, ...values) => { const [program, args] = powershell(script, ...values); return exec(program, args, { timeout: 30000 }); };
// Copies a file or folder on this computer; true when it worked.
async function copyPath(src, dst) {
  const r = WINDOWS
    ? await ps("Copy-Item -LiteralPath $args[0] -Destination $args[1] -Recurse -Force", win(src), win(dst)).catch(() => null)
    : await exec("cp", ["-R", src, dst]).catch(() => null);
  return r?.code === 0;
}
// Writes base64 `data` to `path` as bytes. On Windows (spec 014) a binary
// fs.writeFile left an empty file: the base64 goes as text and PowerShell decodes it.
async function writeBase64(path, data) {
  if (!WINDOWS) return fs.writeFile(path, Buffer.from(data, "base64"));
  const b64 = `${path}.b64`;
  await fs.writeFile(b64, data);
  const r = await ps("$o = $args[0]; $t = $o + '.b64'; [IO.File]::WriteAllBytes($o, [Convert]::FromBase64String([IO.File]::ReadAllText($t))); Remove-Item -LiteralPath $t -Force", win(path)).catch(() => null);
  await fs.unlink(b64).catch(() => {});
  if (r?.code !== 0) throw new Error("couldn't write the image");
}
// A file's bytes as base64 (an export's pictures, spec 026); PowerShell on Windows, as
// writeBase64 writes them.
async function readBase64(path) {
  if (!WINDOWS) return Buffer.from(await fs.readFile(path)).toString("base64");
  const r = await ps("[Convert]::ToBase64String([IO.File]::ReadAllBytes($args[0]))", win(path));
  if (r.code !== 0) throw new Error("couldn't read the image");
  return r.stdout.trim();
}
const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp" };
// Entries made into export text at once (spec 026), between pauses.
const EXPORT_CHUNK = 20;
// Exports not kept are temporary: those over a day old go when the next one is made.
const pruneExports = (root) => (WINDOWS
  ? ps("if (Test-Path -LiteralPath $args[0]) { Get-ChildItem -LiteralPath $args[0] -Directory | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-1) } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue }", win(root))
  : exec("sh", ["-c", '[ -d "$1" ] && find "$1" -mindepth 1 -maxdepth 1 -type d -mmin +1440 -exec rm -rf {} +; true', "prune", root])).catch(() => null);
// A folder taken away, on this computer.
const removeFolder = (path) => (WINDOWS ? ps("Remove-Item -LiteralPath $args[0] -Recurse -Force -ErrorAction SilentlyContinue", win(path)) : exec("rm", ["-rf", path])).catch(() => null);
// The last part of a path, either separator.
const baseName = (p) => String(p).split(/[\\/]/).pop();
const shortcut = (key) => (MAC ? `⌘${key}` : `Ctrl+${key}`);
const modeOf = (screen) => /accept edits on/i.test(screen) ? "acceptEdits" : /plan mode on/i.test(screen) ? "plan"
  : /auto mode on/i.test(screen) ? "auto" : /bypass permissions on/i.test(screen) ? "bypassPermissions" : "default";

// Hints a terminal shows while one of its pickers or panels is open.
const DIALOG = /(esc to (cancel|close|exit|go back|dismiss)|enter to (select|confirm|continue|save|apply)|to navigate|↑\/↓|↑↓|(?<!shift\+)tab to switch|space to (toggle|select)|press esc|esc back|enter continue|\besc close\b)/i;

// Code blocks a shell can run as they are: ▶ runs these in a console beside the chat.
const SHELL_LANGS = new Set(["", "sh", "bash", "zsh", "fish", "shell", "console", "shell-session", "terminal", "powershell", "pwsh", "ps1", "ps", "cmd", "bat", "batch", "nu"]);

// The commands in a shell block, without the "$ " prompts a session transcript shows.
function shellCommands(code) {
  const lines = code.split("\n");
  const prompted = lines.filter((l) => /^\s*[$%>]\s/.test(l));
  // A transcript (prompts and output): only the prompted lines are commands.
  return (prompted.length ? prompted.map((l) => l.replace(/^\s*[$%>]\s/, "")) : lines).join("\n").trim();
}

// A reply cut into markdown and fenced code blocks: [{ md } | { code, lang, fence }].
// Fences may be indented (a block inside a list item); its lines lose that indent.
function splitCode(text) {
  const lines = text.split("\n");
  const out = [];
  let md = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^(\s{0,6})(`{3,}|~{3,})\s*([\w+.-]*)\s*$/.exec(lines[i]);
    if (!open) { md.push(lines[i]); continue; }
    const [, indent, fence, lang] = open;
    let j = i + 1;
    while (j < lines.length && !new RegExp(`^\\s{0,6}${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`).test(lines[j])) j++;
    if (j >= lines.length) { md.push(lines[i]); continue; }
    if (md.join("").trim()) out.push({ md: md.join("\n") });
    md = [];
    const code = lines.slice(i + 1, j).map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l.trimStart())).join("\n");
    out.push({ code, lang, fence });
    i = j;
  }
  if (md.join("").trim() || !out.length) out.push({ md: md.join("\n") });
  return out;
}

// A Codex rollout file's thread id.
const threadOf = (file) => /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(file ?? "")?.[1] ?? null;

const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

// Where `hc put` says a file landed: it prints {"bytes", "path"}; the JSON itself was
// once sent to the agent as the path.
function landedPath(stdout) {
  try { return JSON.parse(stdout)?.path ?? null; } catch { return stdout.trim() || null; }
}

export default class Chat extends View {
  init(_props, cx) {
    this.liveView = cx.new(LiveReply, { chat: this });
    // The agent comes in props; localStorage is shared by copies with equal props.
    const p = props() ?? {};
    this.dialog = Boolean(p.overlay);
    this.term = this.dialog ? null : p.terminal ?? null;
    // ushi-naruse: an address is the opening window's ("njv-cachyos-default/t39" from the
    // Mac, "t39" on that machine's own window), so a chat shown in another window lost
    // its agent. herdr-mods labels the agent ushi.id=<id> and passes { id }: each window
    // finds the terminal by that label and uses its own address for it.
    this.termId = this.dialog ? null : p.id ?? null;
    this.resolveTerm();
    this.started = Boolean(p.started);
    // herdr-mods (spec 027): a chat opened in a new tab named `tabName` names the tab
    // after the conversation, while it keeps that name (or the last one given here,
    // kept on the agent as TAB_TITLE so it survives a restart and other windows see it).
    this.tabName = p.tabName ?? null;
    this.tabTitled = null;
    // ushi-naruse: opened over a running agent with { hide: true } (herdr-mods' Open as
    // chat), it hides that agent's terminal once, as "Hide terminal" does.
    this.hideAtStart = Boolean(p.hide);
    // ... and hides it when herdr-mods asks (its × on the terminal): requests from now on.
    this.seenHide = Date.now();
    // What the New chat form launched with; Claude doesn't log its effort.
    if (p.model || p.effort) this.chosen = { model: p.model, effort: p.effort, logged: null };
    if (shared("chat.bind")) setShared("chat.bind", null); // left by an earlier version
    this.gen = 0;
    this.t = null;
    // Element ids of replies first drawn live (spec 008 R15): entry key -> "streaming-N".
    // A logged reply keeps the id its live copy had, so it isn't drawn anew; each new
    // live reply gets the next N, so two rows never share one.
    this.liveIds = {};
    this.streamN = 0;
    this.liveShown = false;
    // Live replies the log has had (flat text): never shown live again, though a later
    // user entry hides them from logged() (a queued message starting the next turn
    // while the screen still shows the old reply).
    this.matched = new Set();
    this.limit = PAGE;
    this.open = new Set();
    // ushi-naruse (spec 009): subagent logs being followed and scripts' latest output,
    // by tool call id; row heights, to scroll to a row (the background strip).
    this.subs = {};
    this.outputs = {};
    this.heights = {};
    this.seek = null;
    this.stopping = new Set();
    this.images = {};
    this.attach = [];
    this.recall = null; // ↑/↓ through earlier messages: recallStep's state
    this.pending = []; // sent, not yet in the log: { text, files, users } (users: user messages the log had then)
    this.off = 0;
    this.stick = true;
    this.chatScroll = ScrollHandle.new();
    this.viewH = 0;
    this.width = 600;
    this.ticks = 0;
    this.catalogs = {};
    // One pending watchFolder per folder: a watch that loses the 15-second
    // race stays open until the folder changes, so starting a new one each
    // time piles them up until Herdr's task limit stops the chat loading.
    this.watches = {};
    this.cmds = null; // the / menu's commands for this agent and folder
    // The side chat (/btw): questions about the conversation, answered by a
    // read-only fork of it, so the agent is never interrupted.
    this.side = { open: false, items: [], off: 0, viewH: 0, contentH: 0 };
    this.menuSel = 0;
    this.cfg = { kind: shared("chat.kind") ?? "claude", machine: p.machine ?? null, folder: null, model: null, effort: null };

    this.input = TextareaState.new({ placeholder: this.dialog ? "What should the agent do? (optional)" : "Ask anything · / for commands" });
    this.input.set_auto_grow(1, 10);
    this.input.on("submit", (e, cx) => { if (!e?.shift) this.send(cx); });
    this.input.on("paste_other", (_e, cx) => this.pasteImage(cx));
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.input.on("change", (_e, cx) => {
      const v = this.input.value(), e = emojify(v);
      if (e !== v) this.input.set_value(e);
      this.updateEmoji(cx);
      this.updateMention(cx);
      cx.notify();
    });
    this.draftId = this.dialog ? null : this.termId ?? this.term;
    this.savedDraft = loadDraft(this.draftId);
    if (this.savedDraft) this.input.set_value(this.savedDraft);
    this.input.focus();
    // A question's "Type something." choice, typed in its row (questionView): Enter
    // moves the terminal's selection there and types it, Esc goes back to the choices.
    this.ownAnswer = InputState.new({ placeholder: "Type your answer · Enter to send · Esc to go back" });
    this.ownAnswer.on("submit", (_e, cx) => this.sendOwn(cx));
    this.search = InputState.new({ placeholder: "Search this conversation" });
    this.search.on("change", (_e, cx) => { this.toBottom(); cx.notify(); });
    this.sideInput = TextareaState.new({ placeholder: "Ask about this conversation…" });
    this.sideInput.set_auto_grow(1, 6);
    this.sideInput.on("submit", (e, cx) => {
      if (e?.shift) return;
      const q = this.sideInput.value().trim();
      this.sideInput.set_value("");
      this.askSideQ(q, cx);
    });
    // The message box keeps ↑/↓ for itself; while the / menu is open (its
    // wrapper is then "ChatMenu") they move the menu's highlight instead.
    try {
      cx.bind_keys([
        { keystroke: "up", action: "chat_menu_up", context: "ChatMenu > Input" },
        { keystroke: "down", action: "chat_menu_down", context: "ChatMenu > Input" },
        { keystroke: "up", action: "chat_menu_up", context: "ChatMenuNav > Input" },
        { keystroke: "down", action: "chat_menu_down", context: "ChatMenuNav > Input" },
        { keystroke: "left", action: "chat_menu_left", context: "ChatMenuNav > Input" },
        { keystroke: "right", action: "chat_menu_right", context: "ChatMenuNav > Input" },
        { keystroke: MAC ? "cmd-;" : "ctrl-;", action: "chat_side_toggle", context: "ChatRoot" },
        { keystroke: MAC ? "cmd-f" : "ctrl-f", action: "chat_search", context: "ChatRoot" },
        { keystroke: "escape", action: "chat_search_close", context: "ChatSearch" },
        { keystroke: "escape", action: "chat_menu_escape", context: "ChatPanel > Input" },
        { keystroke: "escape", action: "chat_menu_escape", context: "ChatMenu > Input" },
        { keystroke: "escape", action: "chat_menu_escape", context: "ChatMenuNav > Input" },
        { keystroke: "up", action: "chat_menu_up", context: "ChatHistory > Input" },
        { keystroke: "down", action: "chat_menu_down", context: "ChatHistory > Input" },
        { keystroke: "up", action: "chat_menu_up", context: "ChatPanel > Input" },
        { keystroke: "down", action: "chat_menu_down", context: "ChatPanel > Input" },
        { keystroke: "left", action: "chat_menu_left", context: "ChatPanel > Input" },
        { keystroke: "right", action: "chat_menu_right", context: "ChatPanel > Input" },
        // The message box indents on Tab (an action, which runs before key listeners):
        // Tab picks in a menu or takes Claude's suggestion first (tabTakes), else indents.
        ...["ChatMenu", "ChatMenuNav", "ChatPanel", "ChatHistory"].map((c) => ({ keystroke: "tab", action: "chat_menu_tab", context: `${c} > Input` })),
      ]);
    } catch {}

    cx.spawn(async (cx) => {
      await fs.mkdir(`${appHome()}/${CACHE}`, { recursive: true }).catch(() => {});
      if (WINDOWS) await ps("Get-ChildItem -LiteralPath $args[0] -File -Recurse | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-7) } | Remove-Item -Force", win(`${appHome()}/${CACHE}`)).catch(() => {});
      else await exec("find", [`${appHome()}/${CACHE}`, "-mtime", "+7", "-type", "f", "-delete"]).catch(() => {});
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.input.focus();
        // ushi-naruse: palette and key commands, for the focused chat only.
        else if (c === "back" && this.focusedMine()) this.backToTerminal(cx);
        else if (c === "terminal" && this.focusedMine()) this.toggleTerminal(cx);
        else if (c === "font-bigger" && this.focusedMine()) this.setFont(1);
        else if (c === "font-smaller" && this.focusedMine()) this.setFont(-1);
        else if (c === "font-reset" && this.focusedMine()) this.setFont(0);
        else if (c === "glow" && this.focusedMine()) toggleGlow(); // ANIM-REDRAW:
        else if (c === "search" && this.focusedMine()) (this.searching ? this.closeSearch(cx) : this.openSearch(cx));
        cx.notify();
      }
    });
    if (this.dialog) this.loadCatalog(this.cfg.kind, this.cfg.machine, cx);
    this.checkTimer = cx.timer.every(2000, (cx) => this.check(cx));
    this.check(cx);
    cx.timer.every(3000, (cx) => this.checkMount(cx));
    cx.timer.every(1000, (cx) => { this.focusInput(); if (this.staleHidden && this.isShown()) { this.staleHidden = false; cx.notify(); } });
  }

  // ushi-naruse: the cursor goes to the message box when this chat becomes the one in
  // use: its pane focused in the active window, by any route (Ctrl+Tab, the inbox,
  // another window raising this one, a click on its header), not only by pane.go's
  // "focus". Switching windows counts: its pane stays focused in its own window
  // meanwhile. Left alone while the new-chat form or the side question has it.
  // A switcher (Ctrl+Tab, Ctrl+Space; spaces-bar) also asks for it once it has shown
  // something ("ushi-naruse.focus-request": when): its dialog had the keyboard, and
  // gives it back as it closes, so the chat in use then (within 1.5 s) takes it.
  focusInput() {
    const inUse = appWindow()?.active !== false && Boolean(this.myPane()?.focused);
    const req = Number(shared("ushi-naruse.focus-request")) || 0;
    const asked = req > (this.focusAsked ?? 0) && Date.now() - req < 1500;
    if (inUse && (!this.wasInUse || asked) && !this.dialog && !this.side.open) {
      this.input.focus();
      if (asked) this.focusAsked = req;
    }
    this.wasInUse = inUse;
  }

  // ushi-naruse: this chat's pane, as its agent's ushi.chat label names it (herdr-mods sets
  // it; a mod pane's props don't carry its own id), else as the agent's tab shows it.
  ownPane() {
    const local = (id) => String(id ?? "").slice(String(id ?? "").lastIndexOf("/") + 1);
    const named = this.terminal()?.labels?.["ushi.chat"];
    return (named && panes().find((p) => p.mod === "ushi-naruse" && local(p.pane) === local(named)))
      || panes().find((p) => p.pane === this.pane && p.mod === "ushi-naruse") || null;
  }

  // Debug trace of what the chat draws (vanishing replies, #32): on while the file
  // data/ushi-naruse/trace-on exists; each change of the drawn rows goes to
  // data/ushi-naruse/trace-<chat>.log (the last 4000 lines).
  traceCheck() {
    const dir = `${appHome()}/${CACHE}`;
    (WINDOWS ? fs.exists(`${dir}/trace-on`) : exec("test", ["-e", `${dir}/trace-on`]).then((r) => r.code === 0))
      .then((on) => { this.tracing = on; }).catch(() => {});
    if (!this.traceDirty) return;
    this.traceDirty = false;
    const name = String(this.termId ?? this.term ?? "chat").replace(/[^\w-]/g, "_");
    fs.writeFile(`${dir}/trace-${name}.log`, this.traceLines.join("\n") + "\n").catch(() => {});
  }

  trace(shown, live) {
    const snip = (x) => String(x ?? "").replace(/\s+/g, " ").trim().slice(0, 48);
    const row = (e) => {
      const id = this.drawnAs(e).key;
      if (e.kind === "tools") return `${id} tools(${e.items.length}) ${e.items.map((i) => i.name).slice(-3).join(",")}${e.items.some((i) => i.bg?.status === "running") ? " bg-running" : ""}`;
      return `${id} ${e.kind}${e.command ? "/cmd" : ""}: ${snip(e.text ?? e.title ?? e.card)}`;
    };
    const lines = [
      ...shown.slice(-12).map(row),
      live ? `LIVE streaming-${this.streamN}: ${snip(live)}` : null,
      this.running ? `RUNNING ${snip(JSON.stringify(this.running))}` : null,
      ...this.pending.map((p) => `PENDING ${snip(p.text)}`),
    ].filter(Boolean);
    const sig = lines.join("\n");
    if (sig === this.traceLast) return;
    this.traceLast = sig;
    const now = new Date();
    const stamp = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}.${String(now.getMilliseconds()).padStart(3, "0")}`;
    (this.traceLines ??= []).push(`${stamp} entries=${this.t?.entries.length ?? 0} stream=${this.stream ? "yes" : "no"}`, ...lines.map((l) => `   ${l}`));
    if (this.traceLines.length > 4000) this.traceLines.splice(0, this.traceLines.length - 4000);
    this.traceDirty = true;
  }

  // ushi-naruse: keeps the agent's ushi.chat label on this chat's pane. The app can
  // restore a pane under a new id; a label naming the old one made the agents list
  // open the hidden terminal's tab, which flashed up until the chat sent it back.
  // A cleared label (Back to terminal, the chat closing) is left alone.
  fixOwner(term, mine) {
    const local = (id) => String(id ?? "").slice(String(id ?? "").lastIndexOf("/") + 1);
    const named = term?.labels?.["ushi.chat"];
    if (!named || !mine || term.state !== "live" || local(named) === local(mine.pane)) return;
    if (Date.now() - (this.ownerFixed ?? 0) < 10000) return;
    this.ownerFixed = Date.now();
    hc(["label", this.term, `ushi.chat=${local(mine.pane)}`]).catch(() => {});
  }

  // Whether the focused pane is this chat (every copy gets each command).
  focusedMine() {
    return Boolean(this.ownPane()?.focused);
  }

  // ushi-naruse: this window's address for the agent (see termId in init).
  resolveTerm() {
    if (!this.termId) return;
    const t = terminals().find((x) => x.labels?.["ushi.id"] === this.termId);
    if (t && t.address !== this.term) { this.term = t.address; this.file = null; }
  }

  // herdr-mods (spec 031): a chat without an id whose address isn't one of this
  // window's terminals was opened in another window, which names machines its own way
  // ("njv-cachyos-default/t48" from the Mac is "t48" in njv-cachyos's window). Each
  // machine this window knows is tried as that window, mapped by core ids
  // (findAddress); the chat moves to the one agent terminal that fits. Asked at most
  // once a minute, and only while the terminal is unknown.
  mapTerm(cx) {
    if (this.dialog || !this.term || this.mapping) return;
    if (this.termId && terminals().some((x) => x.labels?.["ushi.id"] === this.termId)) return;
    const all = terminals();
    if (!all.length || all.some((x) => x.address === this.term)) return;
    if (Date.now() - (this.mappedAt ?? 0) < 60000) return;
    this.mapping = true;
    this.mappedAt = Date.now();
    const asked = this.term;
    cx.spawn(async (cx) => {
      try {
        const json = async (run) => { try { const r = await run; return r?.code === 0 ? JSON.parse(r.stdout) : null; } catch { return null; } };
        const names = machines().map((m) => m.name).filter(Boolean);
        const [mine, status, ...theirs] = await Promise.all([
          json(hc(["machine", "ls", "--json"])), json(hc(["server", "status", "--json"])),
          ...names.map((on) => json(exec("hc", ["machine", "ls", "--json"], { on, timeout: 15000 }))),
        ]);
        const now = terminals();
        const got = findAddress(asked, {
          here: now.map((x) => x.address),
          agents: now.filter((x) => x.state === "live" && agentKind(x)).map((x) => x.address),
          writers: names.map((spaceMachine, i) => ({ spaceMachine, theirs: theirs[i]?.machines ?? null })),
          ours: mine?.machines ?? [], ownCore: status?.core?.id ?? null,
        });
        if (got && got !== asked && this.term === asked) this.setTerm(got, cx);
      } finally {
        this.mapping = false;
        cx.notify();
      }
    });
  }

  // Whether this chat's address names a machine this window doesn't know (spec 031 R5).
  unknownMachine() {
    const m = machineOf(this.term);
    return Boolean(m) && !machines().some((x) => x.name === m);
  }

  terminal() {
    return terminals().find((x) => x.address === this.term) ?? null;
  }

  // The agent's tab and space, from the labels Herdr gives its terminal.
  label(name) {
    const id = this.terminal()?.labels?.[`herdr.${name}`];
    const m = machineOf(this.term);
    return id ? (m ? `${m}/${id}` : id) : null;
  }

  // This chat's pane: in the agent's tab, or the tab the agent stepped out of.
  myPane() {
    for (const tab of [this.label("tab"), chatTab(this.terminal())]) {
      const mine = tab && panes().find((p) => p.mod === "ushi-naruse" && p.tab === tab);
      if (mine) return mine;
    }
    return null;
  }

  // Whether the agent's terminal is out of sight: in a tab of its own, or behind the zoomed chat.
  termHidden(mine) {
    return away(this.terminal()) || (mine.zoomed && panes().some((p) => p.terminal === this.term && p.tab === mine.tab));
  }

  // The agent's terminal has ended (its pane was closed, or it was killed).
  // Nothing closes by itself: the chat says so and offers Close chat, since
  // terminals() can briefly miss a terminal that's still running.
  ended(term) {
    if (this.dialog || !this.term || term?.state === "live") return false;
    const m = machineOf(this.term);
    return terminals().length > 0 && (!m || machines().find((x) => x.name === m)?.layout === "ready");
  }

  closeChat() {
    const own = panes().find((p) => p.pane === this.pane && p.mod === "ushi-naruse") ?? panes().find((p) => p.mod === "ushi-naruse" && p.focused);
    if (!own) return;
    if (panes().some((p) => p.tab === own.tab && p.pane !== own.pane)) run("pane.close", { pane: own.pane });
    else run("tab.close", { id: own.tab, confirmed: true });
  }

  // The agent's commands, once per agent and folder; the last list shows at
  // once while Claude is asked again (it takes a few seconds).
  loadCmds(term, kind, cx) {
    const folder = term?.foreground?.cwd ?? term?.cwd ?? null;
    const key = kind && folder ? `${kind}|${machineOf(this.term) ?? ""}|${folder}` : null;
    if (!key || key === this.cmdKey) return;
    this.cmdKey = key;
    try { ({ list: this.cmds, models: this.models, account: this.account, version: this.version } = JSON.parse(localStorage.getItem(`cmds2:${key}`) ?? "{}")); } catch { this.cmds = null; }
    cx.spawn(async (cx) => {
      try {
        const got = await loadCommands(kind, folder, machineOf(this.term));
        if (this.cmdKey !== key || !got.list.length) return;
        this.cmds = got.list;
        this.models = got.models;
        this.account = got.account;
        this.version = got.version;
        try { localStorage.setItem(`cmds2:${key}`, JSON.stringify(got)); } catch {}
        cx.notify();
      } catch {}
    });
  }

  // While the agent works: the reply it's writing, read off its terminal a few
  // times a second, until the log has it.
  follow(kind, cx) {
    const loop = (this.streamLoop = { beat: Date.now() });
    // Nothing live yet: a reply's lines seen in parts join only within this run, not
    // onto the last turn's.
    if (!this.stream) this.streamRaw = null;
    cx.spawn(async (cx) => {
      while (this.streamLoop === loop && this.terminal()?.status === "working") {
        loop.beat = Date.now();
        // --lines only here: herdr-core reads a working agent's screen as is (it
        // scrolls only an idle one, see check()).
        const r = await hc(["read", this.term, "--lines", "80"]).catch(() => null);
        // A read slower than 10 s gets a new loop started (check(), render): this one's
        // screen is then stale, and the new loop owns the live reply.
        if (this.streamLoop !== loop) break;
        let now = r ? live(r.stdout, kind) : null;
        // Claude Code's spinner word ("Galloping"), yours if its spinnerVerbs setting
        // says so: drawn on the working line.
        const verb = r && kind === "claude" ? spinnerVerb(r.stdout) : null;
        if (verb !== this.verb && (verb || !r)) { this.verb = verb; this.notifyShown(cx); }
        // ushi-naruse: a reply taller than the screen is seen in parts (no scrollback):
        // the part on screen joins what the chat had; without an overlap, it keeps that,
        // rather than show less (your message dropped back into view, R15).
        if (now?.continued) {
          const joined = this.streamRaw ? joinLines(this.streamRaw, now.raw) : null;
          now = joined ? { kind: "text", text: textFromRaw(joined), raw: joined }
            : this.stream ? { kind: "text", text: this.stream, raw: this.streamRaw } : null;
        }
        if (now?.raw) this.streamRaw = now.raw;
        const text = now?.kind === "text" ? now.text : null;
        // Between steps the screen can show nothing new, or only text the chat
        // already has: keep the last command's card rather than drop it and
        // bring one back (the page would jump). New reply text replaces it.
        const fresh = text && !this.seen(text);
        const run = now?.kind === "run" ? now : fresh ? null : this.running;
        // ushi-naruse: a reply the log doesn't have yet stays while a command runs under
        // it (the screen moves on before the log is written).
        const shown = text ?? (this.stream && !this.seen(this.stream) ? this.stream : null);
        if (shown !== this.stream || JSON.stringify(run) !== JSON.stringify(this.running)) {
          this.streamShown(); // a reply now logged takes over its live copy's id
          this.stream = shown; this.running = run; this.streamAt = Date.now(); this.notifyShown(cx);
          this.typeOn(cx);
        }
        await cx.sleep(this.isShown() ? 350 : 1500);
      }
      if (this.streamLoop === loop) this.streamLoop = null;
      // A prompt is up (blocked): the reply that led to it stays, as the log often
      // hasn't got it yet; the running card goes, the prompt box shows the call. Once
      // the agent works again, a new loop (started from render) takes over.
      if (!this.streamLoop && this.terminal()?.status === "blocked") {
        if (this.running || this.verb) { this.running = null; this.verb = null; cx.notify(); }
        while (!this.streamLoop && this.terminal()?.status === "blocked") await cx.sleep(350);
        if (this.streamLoop) return;
      }
      // ushi-naruse: the last reply stays until the log has it (a few seconds at most).
      for (let i = 0; i < 15 && !this.streamLoop && this.stream && !this.seen(this.stream); i++) await cx.sleep(350);
      if (this.streamLoop) return;
      this.streamShown();
      this.stream = null;
      this.streamRaw = null;
      this.running = null;
      this.verb = null;
      cx.notify();
    });
  }

  // ushi-naruse: the live reply is revealed a few characters a frame, catching up with
  // the screen within about one read, so text that arrives in whole lines doesn't jump in.
  typeOn(cx) {
    const target = this.stream ?? "";
    const before = this.typedOf ?? "";
    let shared = 0;
    while (shared < before.length && shared < target.length && before[shared] === target[shared]) shared++;
    this.typed = before ? Math.min(this.typed ?? 0, shared) : Math.max(0, target.length - TYPE_FRESH_TAIL);
    this.typedOf = target;
    if (this.typing) return;
    this.typing = true;
    cx.spawn(async (cx) => {
      while (this.stream && this.typed < this.stream.length) {
        await cx.sleep(TYPE_FRAME_MS);
        const s = this.stream;
        if (!s) break;
        if (this.off > 1 || this.scrolledWithin(500) || !this.isShown()) {
          this.typed = s.length;
          this.notifyShown(cx);
          break;
        }
        let next = this.typed + Math.max(2, Math.ceil((s.length - this.typed) / TYPE_CATCH_UP_FRAMES));
        const gap = s.slice(next).search(/\s/);
        if (gap >= 0 && gap < 8) next += gap;
        this.typed = Math.min(s.length, next);
        if (this.liveMounted) cx.notify(this.liveView); else cx.notify();
      }
      this.typing = false;
    });
  }

  /** The live reply as far as it has been revealed. */
  typedLive(text) {
    if (!text || text !== this.stream || this.typed == null || this.typed >= text.length) return text;
    return text.slice(0, this.typed);
  }

  // Copies text and shows a ✓ on the button `id` for a moment.
  copyOut(text, id, cx) {
    cx.spawn(async (cx) => {
      if (!(await copyText(text))) return notify({ title: "No clipboard tool", body: "Install wl-clipboard or xclip to copy", level: "warning", timeout: 4000 });
      this.copied = id;
      cx.notify();
      await cx.sleep(1500);
      if (this.copied === id) { this.copied = null; cx.notify(); }
    });
  }



  // A terminal beside the chat that isn't its agent (a shell split next to it):
  // the one focused last, else the first. Shell code blocks run there.
  shellPane() {
    const mine = this.myPane();
    if (!mine) return null;
    const shells = panes().filter((p) => p.tab === mine.tab && p.terminal && p.terminal !== this.term && !p.program?.agent && !p.status);
    const focused = shells.find((p) => p.focused);
    if (focused) this.lastConsole = focused.terminal;
    return shells.find((p) => p.terminal === this.lastConsole) ?? shells[0] ?? null;
  }

  // Runs a code block in the console: pasted and entered, like typing it there.
  runBelow(code, id, cx) {
    const term = this.terminal();
    const folder = term?.foreground?.cwd ?? term?.cwd ?? undefined;
    this.ran = id;
    cx.notify();
    run("terminal.open", { argv: ["sh", "-c", shellCommands(code)], folder, place: "down" });
    cx.spawn(async (cx) => {
      await cx.sleep(1500);
      if (this.ran === id) this.ran = null;
      cx.notify();
    });
  }

  runInConsole(con, code, id, cx) {
    this.ran = id;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await hc(["send", con.terminal, shellCommands(code)]);
      if (r.code !== 0) this.error = `Couldn't run it in ${con.terminal}: ${r.stderr.trim() || "hc send failed"}`;
      await cx.sleep(1500);
      if (this.ran === id) this.ran = null;
      cx.notify();
    });
  }

  // A reply: its markdown, with each code block drawn on its own so it gets
  // a Copy button and a Play button: shell code runs in a console beside the
  // chat when one is open; otherwise Play puts the code in the message box.
  reply(e, t) {
    const parts = splitCode(e.text ?? "").flatMap((p) => (p.md != null ? splitImages(p.md) : [p]));
    if (parts.length === 1 && parts[0].md != null) return div().w_full().child(this.markdown(e.key, e.text));
    return v_flex().w_full().gap(8).children(parts.map((p, n) => {
      // The first text keeps the reply's own id: a live reply is one text (the screen
      // shows code without fences), and the logged one that replaces it keeps that
      // element, its height and all, instead of a new one that jumps for a frame.
      if (p.md != null) return div().w_full().child(this.markdown(n === 0 ? e.key : `${e.key}-${n}`, p.md));
      if (p.image) return this.articleImage(p.image, `${e.key}-${n}`, t);
      const id = `${e.key}-${n}`;
      const done = this.copied === id;
      // ushi-naruse: a Mermaid block drawn (click: open it to zoom), "drawing…", or its
      // code with why not.
      const diagram = p.lang?.toLowerCase() === "mermaid" ? this.diagrams?.[this.diagramKey(p.code)] : null;
      if (diagram?.rel) {
        const w = Math.min(diagram.w, 760);
        return div().w_full().relative()
          .child(div().id(`mm-${id}`).cursor_pointer().tooltip("Open (zoom)").on_click((_e, cx) => this.showImage(diagram, cx))
            .child(image(diagram.rel).w(w).h(w * diagram.h / diagram.w)))
          .child(h_flex().absolute().top(0).right(0).gap(4).items_center()
            .child(div().pr(4).text_size(tsz(11)).text_color(t.dim).child("mermaid"))
            .child(div().id(`copy-${id}`).size(26).flex().items_center().justify_center().rounded(6).cursor_pointer()
              .bg(t.background).border_1().border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip(done ? "Copied" : "Copy the diagram's source").on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => this.copyOut(p.code, id, cx))
              .child(svg(`mods/ushi-naruse/icons/${done ? "check" : "copy"}.svg`).size(13))));
      }
      if (diagram?.drawing) return div().px(8).py(4).rounded(6).bg(t.raised).text_size(tsz(12)).text_color(t.dim).child("Mermaid diagram (drawing…)");
      const con = SHELL_LANGS.has(p.lang.toLowerCase()) ? this.shellPane() : null;
      const conName = con && ((con.program?.shell && con.program.name) || con.title || con.terminal);
      const btn = (name, icon, tip, action) => div().id(`${name}-${id}`).size(26).flex().items_center().justify_center().rounded(6)
        .cursor_pointer().bg(t.background).border_1().border_color(t.border).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action)
        .child(svg(`mods/ushi-naruse/icons/${icon}.svg`).size(13));
      return div().w_full().relative()
        .child(this.markdown(id, `${p.fence}\n${p.code}\n${p.fence}`))
        .when(Boolean(diagram?.failed), (el) => el.child(v_flex().pt(4).text_size(tsz(12))
          .text_color(/isn't installed/.test(diagram?.failed ?? "") ? t.dim : t.ansi1)
          .children(String(diagram?.failed ?? "").split("\n").map((line) => div().child(line)))))
        .child(h_flex().absolute().top(6).right(6).gap(4).items_center()
          .when(Boolean(p.lang), (el) => el.child(div().pr(4).text_size(tsz(11)).text_color(t.dim).child(p.lang)))
          .child(btn("copy", done ? "check" : "copy", done ? "Copied" : "Copy", (_e, cx) => this.copyOut(p.code, id, cx)))
          .child(con
            ? btn("play", this.ran === id ? "check" : "play", this.ran === id ? `Sent to ${conName}` : `Run in ${conName} (${con.terminal})`, (_e, cx) => this.runInConsole(con, p.code, id, cx))
            : SHELL_LANGS.has(p.lang.toLowerCase())
              ? btn("play", this.ran === id ? "check" : "play", this.ran === id ? "Running below" : "Run in a new terminal below", (_e, cx) => this.runBelow(p.code, id, cx))
              : btn("play", "play", "Put in the message box", (_e, cx) => {
                this.input.set_value("");
                this.input.replace(p.code);
                this.input.focus();
                cx.notify();
              })));
    }));
  }

  // The log's tool call the running card is the screen's copy of: the newest call of
  // this turn the card shows (runMatches), or null (the log hasn't got it yet). That
  // call is drawn once: as the card, under the log's title.
  runCall() {
    if (!this.running) return null;
    const ents = this.t?.entries ?? [];
    for (let i = ents.length - 1; i >= 0 && ents[i].kind !== "user"; i--) {
      const e = ents[i];
      if (e.kind !== "tools") continue;
      for (let n = e.items.length - 1; n >= 0; n--) if (!e.items[n].bg && runMatches(this.running, e.items[n])) return { key: e.key, item: e.items[n] };
    }
    return null;
  }

  // The command or tool running now, with its output so far, as the terminal
  // shows it. item: its call in the log, if known: the card takes the log's title,
  // and stops spinning once the log has the call's result.
  runningView(t, item = null) {
    const r = this.running;
    const title = item ? `${item.name}${item.summary ? " · " + item.summary : ""}` : r.title;
    const done = Boolean(item) && item.result !== null;
    const mono = settings().font_family;
    // Always the same height, its lines never wrapping: the page doesn't move.
    // A line's height follows the text size: a fixed 17 px cut off the bottoms of the
    // terminal font's p, g and _ (Victor Mono's descenders are deep).
    const LINES = 6, LH = Math.ceil(tsz(11.5) * 1.5);
    const out = r.out.slice(-LINES);
    return v_flex().w_full().gap(6).px(12).py(9).rounded(10).border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().h(Math.ceil(tsz(12.5) * 1.6)).gap(8).items_center()
        .child(done ? div().flex_none().text_color(item.error ? t.blocked : t.dim).child(item.error ? "✕" : item.stopped ? "■" : "✓")
          : div().flex_none().text_color(t.working).frames(SPINNER, 90))
        .child(div().flex_1().min_w(0).truncate().text_size(tsz(12.5)).font_medium().when(Boolean(mono) && !item, (d) => d.font_family(mono)).child(title))
        .when(Boolean(r.time), (el) => el.child(div().flex_none().text_size(tsz(11.5)).text_color(t.dim).child(r.time))))
      .child(v_flex().h(LINES * LH + 12).px(10).py(6).rounded(6).bg(t.background).overflow_hidden().justify_end()
        .text_size(tsz(11.5)).text_color(t.muted).when(Boolean(mono), (d) => d.font_family(mono))
        .line_height(`${LH}px`)
        .children(out.map((l) => div().h(LH).flex_none().truncate().child(l || " "))));
  }

  // Whether the log already has this reply text (in this turn). Compared as letters
  // and digits only (flat): the screen shows the reply as Claude Code renders it
  // (links as their text, tables drawn, lines wrapped), the log has its Markdown.
  logged(text) {
    const n = flat(text);
    if (!n) return null;
    // The start or the end: a long reply can be partly off the terminal's screen. A
    // short one whole: its first words ("Now I'll") are in many replies.
    const short = n.length < SHORT, head = n.slice(0, 80), tail = n.slice(-80);
    const ents = this.t?.entries ?? [];
    for (let i = ents.length - 1; i >= 0 && ents[i].kind !== "user"; i--) {
      if (ents[i].kind !== "assistant" && ents[i].kind !== "thinking") continue;
      const e = flat(ents[i].text);
      // ushi-naruse: the matching entry (truthy), so it can take over the live copy's id.
      if (short ? e === n : e.includes(head) || e.includes(tail)) {
        this.matched.add(n);
        if (this.matched.size > 50) this.matched.delete(this.matched.values().next().value);
        return ents[i];
      }
    }
    return null;
  }

  // Logged now, or logged before this turn's user entry hid it.
  seen(text) {
    return !!this.logged(text) || this.matched.has(flat(text));
  }

  // The streamed reply, unless the log already has it. Safe to call more than once a
  // frame. ushi-naruse: the logged reply that replaces a live copy takes over its
  // element id for good (a new element starts with no height for a frame, and the
  // conversation jumped); the next live reply gets a new id.
  streamShown() {
    if (!this.stream) return null;
    const got = this.logged(this.stream);
    if (got) {
      if (this.liveShown && !(got.key in this.liveIds)) { this.liveIds[got.key] = `streaming-${this.streamN}`; this.streamN += 1; }
      this.liveShown = false;
      return null;
    }
    if (this.matched.has(flat(this.stream))) { this.liveShown = false; return null; }
    this.liveShown = true;
    return this.stream;
  }

  // An entry as drawn: a reply first shown live keeps that element id.
  drawnAs(e) {
    const id = this.liveIds[e.key];
    return id ? { ...e, key: id } : e;
  }

  // How often each command was sent here: the menu puts those first.
  get usage() {
    if (!this._usage) { try { this._usage = JSON.parse(localStorage.getItem("cmdUsage") ?? "{}"); } catch { this._usage = {}; } }
    return this._usage;
  }

  used(name) {
    this.usage[name] = (this.usage[name] ?? 0) + 1;
    try { localStorage.setItem("cmdUsage", JSON.stringify(this.usage)); } catch {}
  }

  // The / menu while a command is typed, as the Claude app draws it. With
  // nothing typed after the /: your top skills, then submenus for all skills,
  // the model and all commands. With a word: every command that matches.
  slash() {
    if (this.dialog || !this.cmds) return null;
    // Enter's line break lands in the box (where the cursor is) before the
    // submit that reads it; a command name has none.
    const v = this.input.value().replace(/\n/g, "");
    const m = /^\/(\S*)$/.exec(v);
    if (!m || this.menuClosed === v) return null;
    if (v !== this.menuFor) { this.menuFor = v; this.menuSel = 0; if (m[1]) this.menuSub = null; }
    const cmd = (c) => ({ type: "cmd", c });
    let rows;
    if (m[1]) rows = matchCommands(this.cmds, m[1], this.usage).map(cmd);
    else {
      const skills = this.cmds.filter((c) => c.kind === "skill" || c.kind === "plugin");
      const others = this.cmds.filter((c) => c.kind !== "skill" && c.kind !== "plugin");
      if (this.menuSub === "skills") rows = [{ type: "back", label: "All skills" }, ...skills.map(cmd)];
      else if (this.menuSub === "commands") rows = [{ type: "back", label: "All commands" }, ...others.map(cmd)];
      else if (this.menuSub === "model") rows = [{ type: "back", label: "Model" }, ...(this.models ?? []).map((md) => ({ type: "model", m: md }))];
      else if (this.menuSub === "resume") rows = [{ type: "back", label: "Resume a conversation" },
        ...(this.sessions ?? []).map((x) => ({ type: "session", s: x }))];
      else if (this.menuSub === "permissions") rows = [{ type: "back", label: "Permission mode" }, ...modesOf(this.current().kind).map((x) => ({ type: "mode", mode: x }))];
      else {
        const top = [...skills].sort((x, y) => (this.usage[y.name] ?? 0) - (this.usage[x.name] ?? 0)).slice(0, 3);
        rows = [
          ...(skills.length ? [{ type: "header", label: "Skills" }, ...top.map(cmd)] : []),
          ...(skills.length > 3 ? [{ type: "sub", id: "skills", label: "All skills", icon: "scroll" }] : []),
          { type: "sep" },
          ...(this.models?.length ? [{ type: "sub", id: "model", label: "Model", icon: "model", detail: modelName(this.current().cat?.models, this.current().model) }] : []),
          { type: "sep" },
          { type: "sub", id: "commands", label: "All commands", icon: "terminal" },
        ];
      }
    }
    const pickable = rows.filter((r) => r.type !== "header" && r.type !== "sep" && r.type !== "back");
    if (!pickable.length && this.menuSub !== "resume") return null;
    this.menuSel = Math.min(this.menuSel, pickable.length - 1);
    return { rows, pickable, sel: this.menuSel, nav: !m[1] };
  }

  // The : menu, as in Slack: after a colon and two letters, the emoji whose
  // names match, to pick one in place of what's typed.
  updateEmoji(cx) {
    const v = this.input.value().replace(/\n/g, "");
    const m = !this.dialog && !this.slash() && this.emojiClosed !== v ? /(^|\s):([a-z0-9_+\-]{2,})$/i.exec(v) : null;
    if (!m) { this.emoji = null; return; }
    if (this.emoji?.v === v) return;
    cx.spawn(async (cx) => {
      const items = await emojiMatches(m[2], this.emojiUsage);
      if (this.input.value().replace(/\n/g, "") !== v) return;
      this.emoji = items.length ? { v, start: v.length - m[2].length - 1, query: m[2], items, sel: 0 } : null;
      cx.notify();
    });
  }

  emojiMenu() {
    const e = this.emoji;
    return e && e.v === this.input.value().replace(/\n/g, "") ? e : null;
  }

  get emojiUsage() {
    if (!this._emojiUsage) { try { this._emojiUsage = JSON.parse(localStorage.getItem("emojiUsage") ?? "{}"); } catch { this._emojiUsage = {}; } }
    return this._emojiUsage;
  }

  pickEmoji(x, cx) {
    const e = this.emojiMenu();
    if (!e || !x) return;
    this.emojiUsage[x.char] = (this.emojiUsage[x.char] ?? 0) + 1;
    try { localStorage.setItem("emojiUsage", JSON.stringify(this.emojiUsage)); } catch {}
    this.emoji = null;
    this.input.set_value("");
    this.input.replace(e.v.slice(0, e.start) + x.char + " ");
    this.input.focus();
    cx.notify();
  }

  // The @ menu, as in Claude and ChatGPT: after an @, the files and folders
  // of the agent's project whose paths match, to mention one by its path.
  updateMention(cx) {
    const v = this.input.value().replace(/\n/g, "");
    const m = !this.dialog && !this.slash() && this.mentionClosed !== v ? /(^|\s)@([^\s@]*)$/.exec(v) : null;
    if (!m) { this.mention = null; return; }
    const term = this.terminal();
    const folder = term?.foreground?.cwd ?? term?.cwd;
    if (!folder) return;
    const show = () => {
      const q = m[2].toLowerCase();
      const files = this.fileList?.paths ?? [];
      const score = (p) => {
        const l = p.toLowerCase(), base = l.split("/").filter(Boolean).pop() ?? l;
        return !q ? 0 : base.startsWith(q) ? 0 : base.includes(q) ? 1 : l.includes(q) ? 2 : 9;
      };
      const items = files.map((p) => [score(p), p]).filter(([sc]) => sc < 9).sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || a[1].localeCompare(b[1])).slice(0, 50).map(([, p]) => p);
      this.mention = { v, start: v.length - m[2].length - 1, query: m[2], items, sel: 0, loading: !this.fileList };
    };
    show();
    // The project's files: git's list (or a walk outside git), every 30 s at most.
    if (this.fileList?.folder !== folder || Date.now() - this.fileList.at > 30000) {
      if (this.listing) return;
      this.listing = true;
      cx.spawn(async (cx) => {
        const r = await onAgent(machineOf(this.term), `cd "$1" 2>/dev/null || exit 0
          { git ls-files -co --exclude-standard 2>/dev/null || find . -type f -not -path '*/node_modules/*' -not -path '*/.git/*' 2>/dev/null | sed 's|^./||'; } | head -20000`,
          // Windows: git's list, else a walk; paths with / as git gives them.
          "Set-Location -LiteralPath $args[0]; $l = @(git ls-files -co --exclude-standard 2>$null); if ($LASTEXITCODE -ne 0 -or -not $l.Count) { $b = (Get-Location).Path.Length + 1; $l = @(Get-ChildItem -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notmatch '[\\\\/](node_modules|[.]git)[\\\\/]' } | ForEach-Object { $_.FullName.Substring($b).Replace([char]92, [char]47) }) }; $l | Select-Object -First 20000",
          [folder]).catch(() => ({ stdout: "" }));
        const files = r.stdout.split("\n").filter(Boolean);
        const dirs = new Set();
        for (const f of files) { const parts = f.split("/"); for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/") + "/"); }
        this.fileList = { folder, at: Date.now(), paths: [...dirs, ...files] };
        this.listing = false;
        if (this.mention) this.updateMention(cx);
        cx.notify();
      });
    }
  }

  mentionMenu() {
    const e = this.mention;
    return e && e.v === this.input.value().replace(/\n/g, "") && (e.items.length || e.loading) ? e : null;
  }

  pickMention(path, cx) {
    const e = this.mentionMenu();
    if (!e || !path) return;
    this.mention = null;
    this.input.set_value("");
    this.input.replace(e.v.slice(0, e.start) + "@" + path + (path.endsWith("/") ? "" : " "));
    this.input.focus();
    cx.notify();
  }

  mentionView(t) {
    const e = this.mentionMenu();
    const ROWS = 8;
    const start = Math.max(0, Math.min(e.sel - Math.floor(ROWS / 2), e.items.length - ROWS));
    return h_flex().w_full().max_w(COLUMN).child(v_flex().id("mention-menu").w(520).p(6).gap(1).rounded(14).border_1().border_color(t.border).bg(t.popover).shadow_md()
      .child(div().px(10).pt(4).pb(4).text_size(tsz(11)).font_semibold().text_color(t.dim).child(e.loading && !e.items.length ? "Looking for files…" : e.query ? `Files matching "${e.query}"` : "Files in this project"))
      .children(e.items.slice(start, start + ROWS).map((p, n) => {
        const i = start + n, dir = p.endsWith("/");
        const parts = p.replace(/\/$/, "").split("/"), base = parts.pop(), where = parts.join("/");
        return h_flex().id(`men-${i}`).px(10).py(5).gap(8).rounded(8).items_center().cursor_pointer()
          .bg(i === e.sel ? t.selected : t.popover)
          .on_hover((on, cx) => { if (on && e.sel !== i) { e.sel = i; cx.notify(); } })
          .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
          .on_click((_ev, cx) => this.pickMention(p, cx))
          .child(svg(`mods/files/${dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.dim))
          .child(div().flex_none().text_size(tsz(13)).text_color(t.foreground).child(base + (dir ? "/" : "")))
          .child(div().flex_1().min_w(0).truncate().text_size(tsz(12)).text_color(t.dim).child(where));
      }))
      .child(div().px(10).pt(4).pb(2).text_size(tsz(11)).text_color(t.dim).child("↑↓ choose · Tab or Enter pick · Esc close")));
  }

  emojiView(t) {
    const e = this.emojiMenu();
    const ROWS = 8;
    const start = Math.max(0, Math.min(e.sel - Math.floor(ROWS / 2), e.items.length - ROWS));
    return h_flex().w_full().max_w(COLUMN).child(v_flex().id("emoji-menu").w(380).p(6).gap(1).rounded(14).border_1().border_color(t.border).bg(t.popover).shadow_md()
      .child(div().px(10).pt(4).pb(4).text_size(tsz(11)).font_semibold().text_color(t.dim).child(`Emoji matching ":${e.query}"`))
      .children(e.items.slice(start, start + ROWS).map((x, n) => {
        const i = start + n;
        return h_flex().id(`emo-${i}`).px(10).py(5).gap(10).rounded(8).items_center().cursor_pointer()
          .bg(i === e.sel ? t.selected : t.popover)
          .on_hover((on, cx) => { if (on && e.sel !== i) { e.sel = i; cx.notify(); } })
          .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
          .on_click((_ev, cx) => this.pickEmoji(x, cx))
          .child(div().w(24).flex_none().text_size(tsz(18)).child(x.char))
          .child(div().flex_1().min_w(0).truncate().text_size(tsz(13)).text_color(i === e.sel ? t.foreground : t.muted).child(`:${x.name}:`));
      }))
      .child(div().px(10).pt(4).pb(2).text_size(tsz(11)).text_color(t.dim).child("↑↓ choose · Tab or Enter pick · Esc close")));
  }

  // Whether Tab is the chat's (a menu's pick, the panel, Claude's suggestion) rather
  // than the message box's indent.
  tabTakes() {
    if (this.mentionMenu() || this.emojiMenu() || this.slash()) return true;
    if (this.panelLive()) return true;
    return Boolean(this.suggestion) && !this.input.value().trim();
  }

  // The panel takes the keys while the message box is empty.
  panelLive() {
    return Boolean(this.panel?.seen) && !this.input.value().replace(/\n/g, "").trim();
  }

  menuKey(e, cx) {
    const mm = this.mentionMenu();
    if (mm) {
      const k = e.keystroke;
      if ((k === "up" || k === "down" || k === "ctrl-p" || k === "ctrl-n") && mm.items.length) mm.sel = (mm.sel + (k === "up" || k === "ctrl-p" ? -1 : 1) + mm.items.length) % mm.items.length;
      else if (k === "tab" || k === "enter") return this.pickMention(mm.items[mm.sel], cx);
      else if (k === "escape") { this.mentionClosed = mm.v; this.mention = null; }
      else return;
      cx.stop_propagation();
      return cx.notify();
    }
    const em = this.emojiMenu();
    if (em) {
      const k = e.keystroke;
      if (k === "up" || k === "down" || k === "ctrl-p" || k === "ctrl-n") em.sel = (em.sel + (k === "up" || k === "ctrl-p" ? -1 : 1) + em.items.length) % em.items.length;
      else if (k === "tab" || k === "enter") return this.pickEmoji(em.items[em.sel], cx);
      else if (k === "escape") { this.emojiClosed = em.v; this.emoji = null; }
      else return;
      cx.stop_propagation();
      return cx.notify();
    }
    if (!this.slash() && this.panelLive()) {
      const map = { up: "up", down: "down", left: "left", right: "right", tab: "tab", escape: "esc" };
      if (map[e.keystroke]) { this.panelKeys(map[e.keystroke]); cx.stop_propagation(); return cx.notify(); }
    }
    // Tab in an empty box takes Claude's suggestion (ushi-naruse).
    if (e.keystroke === "tab" && this.suggestion && !this.slash() && !this.input.value().trim()) {
      this.acceptSuggestion(cx);
      cx.stop_propagation();
      return;
    }
    const m = this.slash();
    if (!m) return this.recallKey(e, cx);
    const k = e.keystroke;
    if (k === "up" || k === "down" || k === "ctrl-p" || k === "ctrl-n") {
      const d = k === "up" || k === "ctrl-p" ? -1 : 1;
      this.menuSel = (m.sel + d + m.pickable.length) % m.pickable.length;
    } else if (k === "tab" || k === "enter") this.choose(m.pickable[m.sel], cx);
    else if (k === "right" && m.pickable[m.sel]?.type === "sub") this.choose(m.pickable[m.sel], cx);
    else if ((k === "left" || k === "escape") && this.menuSub) { this.menuSub = null; this.menuSel = 0; }
    else if (k === "escape") this.menuClosed = this.input.value().replace(/\n/g, "");
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  // ↑/↓ go through earlier messages (no menu or panel open) while the box holds one
  // line or an unchanged recalled message; in a draft of several lines they move the
  // cursor, as the box's own keys.
  recallLive() {
    if (this.slash() || this.emojiMenu() || this.mentionMenu() || this.panelLive()) return false;
    const value = this.input.value();
    return !value.includes("\n") || value === this.recall?.shown;
  }

  // ↑ brings back an earlier message, newest first; ↓ steps forward again, to the
  // unsent draft (as Claude Code's terminal).
  recallKey(e, cx) {
    const dir = { up: -1, down: 1 }[e.keystroke];
    if (!dir) return;
    const value = this.input.value();
    const history = sentHistory(this.t?.entries, this.pending.map((p) => p.text));
    const next = recallStep(this.recall, dir, value, history);
    if (!next) return;
    this.recall = next;
    this.input.set_value(next.shown);
    cx.stop_propagation();
    cx.notify();
  }

  // A pick from the menu. A command goes into the message box as a chip, to
  // add what it takes and send; it isn't sent yet, as in the Claude app.
  choose(row, cx) {
    if (!row) return;
    if (row.type === "sub") { this.menuSub = row.id; this.menuSel = 0; return cx.notify(); }
    if (row.type === "model") { this.input.set_value(""); this.menuSub = null; this.applyModel(row.m.id, null, cx); return cx.notify(); }
    if (row.type === "session") { this.input.set_value(""); this.menuSub = null; this.deliverCommand(`/resume ${row.s.id}`, cx); return cx.notify(); }
    if (row.type === "mode") { this.input.set_value(""); this.menuSub = null; this.setMode(row.mode, cx); return cx.notify(); }
    const c = row.c;
    this.menuSub = null;
    this.input.set_value("");
    this.input.replace_with_token({ id: `cmd:${c.name}`, text: `/${c.name}`, label: `/${c.label ?? c.name}` });
    this.input.replace(" ");
    this.input.focus();
    cx.notify();
  }

  // Commands the chat answers itself, as the Claude app does; false sends it on.
  hostCommand(cmd, args, cx) {
    const clear = () => { this.input.set_value(""); return true; };
    if (cmd.action === "model" && !args && this.models?.length) return this.openSub("model");
    if ((cmd.action === "model" || cmd.action === "effort") && !args) { this.showModels = true; return clear(); }
    if (cmd.action === "status" || cmd.action === "usage") { this.hostCard(cmd.action, cx); return clear(); }
    if (["memory", "hooks", "mcp", "skills", "plugins", "config"].includes(cmd.action) && !args) { this.infoCard(cmd.action, cx, cmd.name); return clear(); }
    if (cmd.action === "help") { this.openSub("commands"); return true; }
    if (cmd.action === "diff") {
      run("layout.select", { stack: "panel-body", child: "changes" });
      run("layout.show", { id: "panel" });
      return clear();
    }
    if (cmd.action === "copy") {
      const n = Number(args) || 1;
      const said = (this.t?.entries ?? []).filter((x) => x.kind === "assistant");
      const text = said[said.length - n]?.text;
      if (text) copyText(text).then((ok) => notify(ok ? { title: "Copied", body: n > 1 ? `Response ${n} from the end` : "Last response", timeout: 2000 }
        : { title: "No clipboard tool", body: "Install wl-clipboard or xclip to copy", level: "warning", timeout: 4000 }));
      else notify({ title: "Nothing to copy yet", timeout: 2000 });
      return clear();
    }
    if (cmd.action === "permissions" && !args && this.current().kind) {
      this.readMode(cx);
      return this.openSub("permissions");
    }
    if (cmd.action === "resume" && !args && this.current().kind) {
      this.sessions = null;
      const term = this.terminal(), mine = sessionOf(this.file) ?? threadOf(this.file);
      const folder = term?.foreground?.cwd ?? term?.cwd ?? "";
      cx.spawn(async (cx) => {
        const list = this.current().kind === "codex"
          ? ((await codexCalls(folder, [["thread/list", { cwd: folder, limit: 40, sourceKinds: ["cli", "vscode", "exec", "appServer"] }]], machineOf(this.term)).catch(() => [null]))[0]?.data ?? [])
            .map((x) => ({ id: x.id, title: (x.name ?? x.preview ?? "").split("\n")[0], at: (x.updatedAt ?? 0) * 1000 }))
          : await listSessions(folder, machineOf(this.term)).catch(() => []);
        this.sessions = list.filter((x) => x.id !== mine).map((x) => ({ ...x, when: ago(x.at) }));
        cx.notify();
      });
      return this.openSub("resume");
    }
    return false;
  }

  // Opens one of the / menu's submenus on its own: /model, /resume, /permissions.
  openSub(id) {
    this.input.set_value("/");
    this.input.set_selected_range({ start: 1, end: 1 });
    this.menuFor = "/";
    this.menuClosed = null;
    this.menuSub = id;
    this.menuSel = 0;
    this.input.focus();
    return true;
  }

  // A command typed for the agent on the user's behalf.
  deliverCommand(text, cx) {
    cx.spawn(async (cx) => this.deliver(text, [], cx));
  }

  // Claude Code shows its permission mode in its footer; Codex's is what the
  // log last said.
  readMode(cx) {
    if (this.current().kind !== "claude") return;
    cx.spawn(async (cx) => {
      const r = await hc(["read", this.term]).catch(() => null);
      if (r) { this.mode = { id: modeOf(r.stdout), logged: this.t?.mode }; cx.notify(); }
    });
  }

  // Claude Code switches permission mode with shift+tab, in a cycle: press it
  // until the terminal's footer shows the mode picked. Codex picks one from its
  // /permissions list, by the number in front of it.
  setMode(mode, cx) {
    const kind = this.current().kind;
    this.mode = { id: mode.id, logged: this.t?.mode };
    cx.spawn(async (cx) => {
      const sleep = (s) => cx.sleep(s * 1000);
      if (kind === "codex") {
        await hc(["send", this.term, "/permissions"]);
        for (let i = 0; i < 15; i++) {
          await sleep(0.3);
          const lines = (await hc(["read", this.term])).stdout.split("\n");
          const row = lines.map((l) => /^\s*(?:›\s*)?(\d)\.\s+(.*)$/.exec(l)).find((m) => m && mode.match.test(m[2]));
          if (row) { await hc(["keys", this.term, row[1]]); return cx.notify(); }
        }
        await hc(["keys", this.term, "esc"]);
        this.mode = null;
        notify({ title: `Codex didn't offer ${mode.label}`, body: "Pick it with /permissions in its terminal", level: "warning", timeout: 5000 });
        return cx.notify();
      }
      if (mode.id === "bypassPermissions" && !(await this.bypassReady(cx))) return cx.notify();
      for (let i = 0; i < 6; i++) {
        const screen = (await hc(["read", this.term])).stdout;
        if (modeOf(screen) === mode.id || DIALOG.test(screen)) break;
        await hc(["keys", this.term, "shift+tab"]);
        await sleep(0.35);
      }
      // A mode it didn't reach (a dialog, a disabled mode): say where it ended up.
      this.readMode(cx);
    });
  }

  // Bypass is in Claude's shift+tab cycle only when it was started with
  // --allow-dangerously-skip-permissions: an idle session in a shell is resumed with it.
  async bypassReady(cx) {
    let info = {};
    try { info = JSON.parse((await hc(["get", this.term])).stdout); } catch {}
    const fg = info.foreground?.argv ?? [];
    if (fg.some((a) => /^--(allow-)?dangerously-skip-permissions$/.test(a))) return true;
    const fail = (body) => {
      this.mode = null;
      notify({ title: "Bypass permissions needs a restart", body, level: "warning", timeout: 6000 });
      return false;
    };
    const sid = sessionOf(this.file);
    if (!sid || !/(^|\/)-?(zsh|bash|sh|fish)$/.test(info.argv?.[0] ?? "")) return fail("Start Claude with --allow-dangerously-skip-permissions");
    if (info.status?.state === "working") return fail("Claude is working: pick it again when the turn ends");
    const accepted = await catalog("claude", machineOf(this.term)).then((c) => c.bypassAccepted).catch(() => false);
    if (!accepted) return fail("Accept it once first: run claude --allow-dangerously-skip-permissions in a terminal and answer Yes");
    const keep = [];
    for (let i = 1; i < fg.length; i++) if (["--model", "--effort", "--settings", "--add-dir", "--agent"].includes(fg[i]) && fg[i + 1]) keep.push(fg[i], fg[++i]);
    const quote = (a) => `'${a.replace(/'/g, "'\\''")}'`;
    const exit = async () => {
      let pid = null;
      try { pid = JSON.parse((await hc(["get", this.term])).stdout).foreground?.pid; } catch {}
      await hc(["send", this.term, "/exit"]);
      for (let i = 0; i < 60; i++) {
        await cx.sleep(250);
        try { if (JSON.parse((await hc(["get", this.term])).stdout).foreground?.pid !== pid) return true; } catch {}
      }
      return false;
    };
    const resume = (...flags) => hc(["send", this.term, ["claude", "--resume", sid, ...flags, ...keep].map(quote).join(" ")]);
    if (!(await exit())) return fail("Claude didn't exit; restart it with --allow-dangerously-skip-permissions");
    await resume("--allow-dangerously-skip-permissions");
    for (let i = 0; i < 80; i++) {
      await cx.sleep(250);
      const screen = (await hc(["read", this.term])).stdout;
      // Its default answer exits, and a sub-agent's message would give it: resumed without the flag.
      if (/Yes, I accept/.test(screen)) {
        await hc(["keys", this.term, "esc"]);
        await cx.sleep(1500);
        await resume();
        return fail("Claude still asks to accept Bypass: run claude --allow-dangerously-skip-permissions in a terminal and answer Yes");
      }
      if (/shortcuts|accept edits on|plan mode on|auto mode on/i.test(screen)) break;
    }
    await cx.sleep(500);
    return true;
  }

  // Opens a file to edit in a dialog (memory files, settings).
  editFile(file, title) {
    openOverlay({ mod: "ushi-naruse-file", kind: "dialog", width: 820, height: 600, props: { file, title } });
  }

  // The cards for /memory, /hooks, /mcp, /skills, /plugin and /config: what
  // Claude or Codex reports, with what can be done about each.
  infoCard(what, cx, name = what) {
    if (!this.t) return;
    const { kind } = this.current();
    const TITLES = { memory: "Memory", hooks: "Hooks", mcp: "MCP servers", skills: "Skills", plugins: "Plugins", config: "Settings" };
    this.t.push({ kind: "user", command: true, text: `/${name}`, images: [] });
    const e = this.t.push({ kind: "card", card: "info", title: TITLES[what], loading: true, sections: [], buttons: [] });
    this.toBottom();
    const term = this.terminal();
    const folder = term?.foreground?.cwd ?? term?.cwd ?? "";
    const on = machineOf(this.term);
    const H = home();
    const say = (text) => (_e, cx) => { this.deliverCommand(text, cx); this.openPanel(text, cx, true); cx.notify(); };
    const edit = (file, title) => () => this.editFile(file, title);
    const ancestors = (f) => { const out = []; let d = f; while (d && d !== "/" && d.startsWith(H) && d !== H) { out.push(d); d = d.replace(/\/[^/]+$/, ""); } return out.reverse(); };
    const sizes = async (files) => {
      const r = await onAgent(on, 'for f; do [ -f "$f" ] && printf "%s\\t%s\\n" "$f" "$(wc -c < "$f" | tr -d " ")"; done; true',
        "foreach ($f in $args) { if ([IO.File]::Exists($f)) { $f + [char]9 + [IO.FileInfo]::new($f).Length } }", files);
      return Object.fromEntries(r.stdout.split("\n").filter(Boolean).map((l) => l.split("\t")));
    };
    const kb = (n) => (n > 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} bytes`);
    cx.spawn(async (cx) => {
      try {
        if (what === "memory") {
          const files = kind === "codex"
            ? [[`${H}/.codex/AGENTS.md`, "Global"], ...ancestors(folder).flatMap((d) => [[`${d}/AGENTS.md`, d === folder ? "This project" : "Parent folder"], [`${d}/AGENTS.override.md`, "Override"]])]
            : [[`${H}/.claude/CLAUDE.md`, "Your memory"], ...ancestors(folder).flatMap((d) => [[`${d}/CLAUDE.md`, d === folder ? "This project" : "Parent folder"], [`${d}/.claude/CLAUDE.md`, "This project"], [`${d}/CLAUDE.local.md`, "Local (not shared)"]]),
              [`${H}/.claude/projects/${folder.replace(/[^A-Za-z0-9-]/g, "-")}/memory/MEMORY.md`, "Auto memory"]];
          const have = await sizes(files.map(([f]) => f));
          e.sections = [{ rows: files.filter(([f]) => have[f]).map(([f, label]) => ({ label, detail: f.replace(H, "~"), status: kb(Number(have[f])), actions: [["Open", edit(f, label)]] })) }];
          if (!e.sections[0].rows.length) e.note = "No memory files yet.";
          const main = `${folder}/${kind === "codex" ? "AGENTS.md" : "CLAUDE.md"}`;
          if (!have[main]) e.buttons.push(["New project memory", edit(main, "This project")]);
          if (kind === "codex") e.buttons.push(["Memory settings", say("/memories")]);
        } else if (what === "hooks") {
          let hooks = [];
          if (kind === "codex") hooks = ((await codexCalls(folder, [["hooks/list", {}]], on))[0]?.data ?? []).flatMap((x) => x.hooks ?? []);
          else hooks = (await control(folder, null, [{ subtype: "get_hooks_listing" }], { on }))[0]?.hooks ?? [];
          e.sections = [{ rows: hooks.map((h) => ({ label: [h.event ?? h.eventName ?? h.hookEventName, h.matcher].filter(Boolean).join(" · ") || "Hook",
            detail: h.command ?? h.hook?.command ?? h.prompt ?? JSON.stringify(h.hooks ?? h), status: h.source ?? h.scope ?? "" })) }];
          if (!hooks.length) e.note = "No hooks set up.";
          e.buttons.push(kind === "codex" ? ["Edit config.toml", edit(`${H}/.codex/config.toml`, "Codex settings")] : ["Edit your settings", edit(`${H}/.claude/settings.json`, "Claude Code settings")]);
          if (kind !== "codex") e.buttons.push(["Edit project settings", edit(`${folder}/.claude/settings.json`, "Project settings")]);
        } else if (what === "mcp") {
          if (kind === "codex") {
            const list = (await codexCalls(folder, [["mcpServerStatus/list", {}]], on))[0]?.data ?? [];
            e.sections = [{ rows: list.map((m) => ({ label: m.name, detail: `${Object.keys(m.tools ?? {}).length} tools${m.toolsError ? ` · ${m.toolsError}` : ""}`,
              status: m.authStatus === "notLoggedIn" ? "needs login" : m.runtimeStatus ?? "",
              actions: m.authStatus === "notLoggedIn" ? [["Log in", say(`/mcp login ${m.name}`)]] : [] })) }];
          } else {
            const list = (await control(folder, null, [{ subtype: "mcp_status" }], { on, delay: 5, timeout: 30 }))[0]?.mcpServers ?? [];
            e.sections = [{ rows: list.map((m) => ({ label: m.name, detail: [m.transport, m.scope, m.urlHost ?? m.config?.command].filter(Boolean).join(" · "),
              status: m.status, actions: [["Reconnect", say(`/mcp reconnect ${m.name}`)], m.status === "disabled" ? ["Enable", say(`/mcp enable ${m.name}`)] : ["Disable", say(`/mcp disable ${m.name}`)]] })) }];
          }
          if (!e.sections[0].rows.length) e.note = "No MCP servers.";
          e.buttons.push(["Open in terminal", say("/mcp")]);
        } else if (what === "skills") {
          const pick = (text) => (_e, cx) => { this.input.set_value(""); this.input.replace(text); this.input.focus(); cx.notify(); };
          if (kind === "codex") {
            const list = ((await codexCalls(folder, [["skills/list", {}]], on))[0]?.data ?? []).flatMap((x) => x.skills ?? []);
            e.sections = [{ rows: list.map((k) => ({ label: k.interface?.displayName ?? k.name, detail: k.interface?.shortDescription ?? k.description, run: pick(`$${k.name} `) })) }];
          } else {
            const list = (this.cmds ?? []).filter((c) => c.kind === "skill" || c.kind === "plugin");
            e.sections = [{ rows: list.map((c) => ({ label: `/${c.name}`, detail: c.desc, run: (_e, cx) => this.choose({ type: "cmd", c }, cx) })) }];
          }
          e.note = "Click one to start a message with it.";
        } else if (what === "plugins") {
          if (kind === "codex") {
            const m = (await codexCalls(folder, [["plugin/list", {}]], on))[0]?.marketplaces ?? [];
            e.sections = m.map((x) => ({ title: x.name, rows: (x.plugins ?? []).filter((q) => q.installed).map((q) => ({ label: q.interface?.displayName ?? q.name,
              detail: q.interface?.shortDescription ?? "", status: q.enabled ? "on" : "off" })) })).filter((x) => x.rows.length);
            e.buttons.push(["Browse plugins", say("/plugins")]);
          } else {
            const [st] = await control(folder, null, [{ subtype: "get_settings" }], { on });
            const raw = await onAgent(on, 'cat "$HOME/.claude/plugins/installed_plugins.json" 2>/dev/null',
              "$f = Join-Path $env:USERPROFILE '.claude\\plugins\\installed_plugins.json'; if ([IO.File]::Exists($f)) { [IO.File]::ReadAllText($f) }", []);
            let installed = {};
            try { installed = JSON.parse(raw.stdout).plugins ?? {}; } catch {}
            const enabled = st?.effective?.enabledPlugins ?? {};
            e.sections = [{ rows: Object.entries(installed).map(([id, v]) => ({ label: id.split("@")[0], detail: `${id.split("@")[1] ?? ""}${v?.[0]?.version ? ` · ${v[0].version}` : ""}`,
              status: enabled[id] === false ? "off" : "on" })) }];
            e.buttons.push(["Browse plugins", say("/plugin")]);
          }
          if (!e.sections.some((x) => x.rows.length)) e.note = "No plugins installed.";
        } else if (what === "config") {
          const show = (v) => (typeof v === "object" ? JSON.stringify(v) : String(v));
          if (kind === "codex") {
            const c = (await codexCalls(folder, [["config/read", {}]], on))[0]?.config ?? {};
            e.sections = [{ rows: Object.entries(c).filter(([, v]) => v != null && !(typeof v === "object" && !Object.keys(v).length)).map(([k, v]) => ({ label: k, detail: show(v) })) }];
            e.buttons.push(["Edit config.toml", edit(`${H}/.codex/config.toml`, "Codex settings")], ["Open in terminal", say("/settings")]);
          } else {
            const [st] = await control(folder, null, [{ subtype: "get_settings" }], { on });
            e.sections = [{ rows: Object.entries(st?.effective ?? {}).map(([k, v]) => ({ label: k, detail: show(v) })) },
              ...(st?.sources ?? []).length ? [{ title: "From", rows: st.sources.map((x) => ({ label: x.source.replace(/Settings$/, ""), detail: Object.keys(x.settings ?? {}).join(", ") })) }] : []];
            e.buttons.push(["Edit your settings", edit(`${H}/.claude/settings.json`, "Claude Code settings")],
              ["Edit project settings", edit(`${folder}/.claude/settings.json`, "Project settings")], ["Open in terminal", say("/config")]);
          }
        }
      } catch (err) {
        e.error = String(err?.message ?? err);
      }
      e.loading = false;
      cx.notify();
    });
    cx.notify();
  }

  // A card the chat makes itself, shown in the conversation as the command and
  // its answer (not sent to the agent, and gone when the chat reloads).
  hostCard(card, cx) {
    if (!this.t) return;
    this.t.push({ kind: "user", command: true, text: `/${card}`, images: [] });
    const e = this.t.push({ kind: "card", card, loading: true });
    this.toBottom();
    const term = this.terminal();
    const folder = term?.foreground?.cwd ?? term?.cwd ?? null;
    cx.spawn(async (cx) => {
      const { kind } = this.current();
      if (kind === "codex") {
        const [limits, account] = await codexCalls(folder, [["account/rateLimits/read", null], ["account/read", {}]], machineOf(this.term)).catch(() => [null, null]);
        const { cat, model, effort } = this.current();
        const ctx = this.t?.context;
        if (card === "status") Object.assign(e, { rows: [
          ["Model", [modelName(cat?.models, model), effort].filter(Boolean).join(" · ")],
          ["Folder", folder],
          ["Session", threadOf(this.file)],
          ["Context", ctx?.window ? `${Math.round(100 * ctx.used / ctx.window)}% full · ${ctx.used.toLocaleString()} of ${ctx.window.toLocaleString()} tokens` : null],
          ["Account", [account?.account?.email, limits?.rateLimits?.planType].filter(Boolean).join(" · ")],
        ].filter(([, v]) => v) });
        else Object.assign(e, { codex: limits?.rateLimits ?? this.t?.limits ?? null });
        e.loading = false;
        return cx.notify();
      }
      if (card === "status") {
        const screen = (await hc(["read", this.term])).stdout;
        const { cat, model, effort } = this.current();
        Object.assign(e, {
          rows: [
            ["Model", [modelName(cat?.models, model), effort].filter(Boolean).join(" · ")],
            ["Mode", /⏵⏵\s*([^(·\n]+?)\s*(?:on)?\s*(?:\(|·|$)/m.exec(screen)?.[1]?.trim() ?? (/plan mode/i.test(screen) ? "plan mode" : "default")],
            ["Folder", folder],
            ["Session", sessionOf(this.file)],
            ["Account", [this.account?.email, this.account?.organization, this.account?.subscriptionType].filter(Boolean).join(" · ")],
            ["Claude Code", this.version],
          ].filter(([, v]) => v),
        });
      } else {
        const [u] = await control(folder, sessionOf(this.file), [{ subtype: "get_usage" }], { on: machineOf(this.term) });
        if (!u || u.error) e.error = u?.error ?? "No answer";
        else Object.assign(e, { usage: u });
      }
      e.loading = false;
      cx.notify();
    });
    cx.notify();
  }

  // The command at the start of the message: a chip, or typed out.
  typedCommand() {
    const name = /^\/(\S+)/.exec(this.input.value().trim())?.[1];
    return name ? (this.cmds ?? []).find((c) => c.name === name || c.aliases.includes(name)) ?? null : null;
  }

  openSide(question, cx) {
    this.side.open = true;
    if (question) this.askSideQ(question, cx);
    this.sideInput.focus();
    cx.notify();
  }

  askSideQ(question, cx) {
    if (!question) return;
    const item = { q: question, a: null, error: null, pending: true, at: Date.now() };
    const history = this.side.items.filter((x) => x.a).map((x) => ({ question: x.q, response: x.a }));
    this.side.items.push(item);
    this.side.off = 0;
    const term = this.terminal();
    const kind = this.current().kind;
    const session = kind === "claude" ? sessionOf(this.file) : kind === "codex" ? this.file : null;
    cx.spawn(async (cx) => {
      if (!session) item.error = kind ? "Send a message in the main chat first: the side chat answers from its conversation." : "Side questions work with Claude Code and Codex agents.";
      else {
        const ask = kind === "codex" ? askCodexSide : askSide;
        const r = await ask(term?.foreground?.cwd ?? term?.cwd ?? null, session, question, history, machineOf(this.term)).catch((e) => ({ error: String(e?.message ?? e) }));
        item.a = r.text ?? null;
        item.error = r.error ?? null;
      }
      item.pending = false;
      cx.notify();
    });
    cx.notify();
  }

  // The side chat pane, beside the conversation.
  sidePane(t) {
    const S = this.side;
    const w = Math.round(Math.min(420, Math.max(300, (this.width + 360) * 0.36)));
    const bubble = (x, i) => v_flex().gap(8)
      .child(h_flex().w_full().justify_start().child(div().max_w(w - 70).px(12).py(8).rounded(14).bg(t.raised).text_size(tsz(12.5)).child(x.q)))
      .child(x.pending
        ? h_flex().gap(8).items_center().text_size(tsz(12)).text_color(t.muted).child(div().text_color(t.working).frames(SPINNER, 90)).child("Thinking…")
        : x.error ? div().text_size(tsz(12)).text_color(t.blocked).child(x.error)
        : div().text_size(tsz(12.5)).child(this.markdown(`side-${i}`, x.a)));
    const content = v_flex().id("side-content").absolute().left(0).right(0).bottom(-S.off).px(14).py(14).gap(18)
      .on_size_change((size, cx) => { S.contentH = size.height; S.off = Math.max(0, Math.min(S.off, S.contentH - S.viewH)); cx.notify(); })
      .when(S.items.length === 0, (el) => el.child(v_flex().gap(6).py(20).items_center().text_size(tsz(12)).text_color(t.dim)
        .child("Ask a quick question about this conversation.")
        .child("The agent keeps working; nothing here is added to its chat.")))
      .children(S.items.map(bubble));
    return v_flex().id("side").flex_none().w(w).h_full().border_l(1).border_color(t.border).bg(t.background)
      .child(h_flex().h(34).px(12).gap(8).items_center().border_b(1).border_color(t.border).bg(t.chrome).text_size(tsz(12))
        .child(div().font_semibold().child("Side chat"))
        .child(div().flex_1().text_color(t.dim).child(shortcut(";")))
        .when(S.items.length > 0, (el) => el.child(div().id("side-clear").px(6).py(2).rounded(5).cursor_pointer().text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { S.items = []; S.off = 0; cx.notify(); }).child("Clear")))
        .child(div().id("side-close").px(6).py(2).rounded(5).cursor_pointer().text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => { S.open = false; this.input.focus(); cx.notify(); }).child("×")))
      .child(div().id("side-scroll").relative().flex_1().min_h(0).overflow_hidden()
        .on_size_change((size, cx) => { S.viewH = size.height; cx.notify(); })
        .on_scroll_wheel((e, cx) => { S.off = Math.max(0, Math.min(S.off + e.delta.y, S.contentH - S.viewH)); cx.notify(); })
        .child(content))
      .child(div().p(10).child(v_flex().rounded(14).border_1().border_color(t.border).bg(t.background)
        .child(Textarea.new(this.sideInput).w_full().px(12).py(9).border_0().bg(t.background).text_size(tsz(12.5)).text_color(t.foreground))));
  }

  // The terminal's own picker or panel, shown in the chat while it's open: its
  // choices to click, or its screen, with the keys it takes. `maybe`: a command
  // that may only print; the panel shows only if a picker turns up.
  openPanel(command, cx, maybe = false) {
    const panel = { command, screen: "", q: null, seen: false, gone: 0, maybe, at: Date.now() };
    this.panel = panel;
    cx.spawn(async (cx) => {
      while (this.panel === panel) {
        await cx.sleep(400);
        if (this.panel !== panel) break;
        const r = await hc(["read", this.term]).catch(() => null);
        const screen = r?.stdout ?? "";
        const tail = screen.split("\n").slice(-30).join("\n");
        const open = DIALOG.test(tail);
        if (open) { panel.seen = true; panel.gone = 0; if (panel.closing && Date.now() - panel.closing > 1500) panel.closing = null; }
        else panel.gone++;
        // Closed once its hints go away, or never opened (the command just ran).
        if ((panel.seen && panel.gone >= (panel.closing ? 1 : 2)) || (!panel.seen && Date.now() - panel.at > (maybe ? 2500 : 6000))) { this.panel = null; cx.notify(); break; }
        panel.screen = screen;
        panel.q = open ? this.asked(parsePrompt(tail, this.agentKind())) : null;
        cx.notify();
      }
    });
  }

  panelKeys(...keys) {
    if (this.panel) {
      this.panel.gone = 0; this.panel.at = Date.now();
      this.panel.closing = keys.includes("esc") ? Date.now() : null;
    }
    hc(["keys", this.term, ...keys]);
  }

  // The panel over the message box.
  panelView(t) {
    const P = this.panel;
    // Gone at once on Esc; back if the picker only stepped back a level.
    if (!P || (!P.seen && P.maybe) || (P.closing && Date.now() - P.closing < 1500)) return null;
    const mono = settings().font_family;
    const key = (k, label) => div().id(`pk-${k}`).px(9).py(4).rounded(6).cursor_pointer().bg(t.raised).text_size(tsz(12))
      .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { this.panelKeys(k); cx.notify(); }).child(label);
    // The dialog's own lines: from the last rule above the bottom of the screen.
    const lines = P.screen.split("\n");
    let end = lines.length;
    while (end > 0 && !lines[end - 1].trim()) end--;
    let top = Math.max(0, end - 26);
    for (let i = end - 2; i > end - 30 && i > 0; i--) if (/^\s*[─━▔▁═]{8,}\s*$/.test(lines[i])) { top = i + 1; break; }
    const shown = lines.slice(top, end).filter((l, i, a) => l.trim() || (i > 0 && a[i - 1].trim()));
    const q = P.q;
    // ushi-naruse: Copy link (its wrapping undone, panelLinks) when the panel shows one,
    // else Copy text.
    const links = q ? [] : panelLinks(shown);
    const copy = links.length ? links[0] : shown.map((l) => l.trimEnd()).join("\n").trim();
    return h_flex().w_full().justify_center().child(v_flex().id("term-panel").w_full().max_w(COLUMN).p(12).gap(10).rounded(14)
      .border_1().border_color(t.accent).bg(t.popover).shadow_md()
      .child(h_flex().gap(8).items_center()
        .child(svg("mods/ushi-naruse/icons/terminal.svg").size(14).text_color(t.dim))
        .child(div().flex_1().text_size(tsz(12.5)).font_semibold().child(P.seen ? `${P.command} · in the terminal` : `${P.command} · opening…`))
        // The panel shows its text as written, so its link can't be clicked: Open link.
        .when(links.length > 0, (el) => el.child(this.button("panel-open", "Open link", (_e, cx) => cx.open_url(links[0]), t)))
        .when(Boolean(copy), (el) => el.child(this.button("panel-copy", links.length ? "Copy link" : "Copy text",
          (_e, cx) => { cx.write_to_clipboard(copy); notify({ title: "Copied", body: links.length ? copy.slice(0, 80) : undefined, timeout: 1500 }); }, t)))
        .child(this.button("panel-term", "Show terminal", (_e, cx) => this.showTerminal(cx), t))
        .child(this.button("panel-close", "Close", (_e, cx) => { this.panelKeys("esc"); this.panel = null; cx.notify(); }, t)))
      .when(Boolean(q), (el) => el
        .child(this.questionView(q, "po", (n, cx) => { this.panelKeys(...choose(q.selected, n)); cx.notify(); }, t)))
      .when(!q && shown.length > 0, (el) => el.child(div().id("panel-screen").w_full().min_w(0).max_h(360).overflow_y_scrollbar().text_size(tsz(11.5)).text_color(t.foreground)
        .when(Boolean(mono), (d) => d.font_family(mono))
        .child(this.markdown("panel-screen", "~~~~text\n" + shown.join("\n") + "\n~~~~"))))
      .child(h_flex().gap(6).flex_wrap().items_center()
        .child(key("up", "↑")).child(key("down", "↓")).child(key("left", "←")).child(key("right", "→"))
        .child(key("tab", "Tab")).child(key("space", "Space")).child(key("enter", "Enter")).child(key("esc", "Esc"))
        .child(div().flex_1())
        .child(div().text_size(tsz(11)).text_color(t.dim).child("With the message box empty, arrows, Tab, Enter and Esc go to it"))));
  }

  // Reads the log again from further back (spec 032 R2); the view keeps its place.
  loadEarlier(cx) {
    if (!this.file || !this.t) return;
    this.window = Math.min((this.window ?? TAIL_BYTES) * 4, MAX_WINDOW);
    this.earlier = true;
    this.start(this.file, machineOf(this.term), this.t.kind, cx);
    cx.notify();
  }

  setTerm(address, cx) {
    this.term = address;
    this.sig = null;
    this.file = null;
    this.t = null;
    this.chosen = null;
    this.gen++;
    this.check(cx);
    cx.notify();
  }

  loadCatalog(kind, machine, cx) {
    const key = `${kind}@${machine ?? ""}`;
    if (this.catalogs[key]) return this.catalogs[key];
    this.catalogs[key] = { models: [], loading: true };
    cx.spawn(async (cx) => {
      try { this.catalogs[key] = await catalog(kind, machine); } catch { this.catalogs[key] = { models: [] }; }
      cx.notify();
    });
    return this.catalogs[key];
  }

  // Follows the terminal: which agent runs there, which log it writes, and
  // what it shows while waiting for the person.
  // While the agent's terminal is away from the chat (Hide terminal), its own
  // tab stays out of sight: going there (the Agents list, a toast) shows the
  // chat instead, and whatever brings the tab back (a finished reply) puts it
  // away again. Called from render too, so the switch is immediate.
  keepAway() {
    const term = this.terminal();
    const own = away(term) && spaces().flatMap((s) => s.tabs).find((x) => x.id === this.label("tab"));
    const mine = own && this.myPane();
    if (!own || !mine) return;
    if (own.active) {
      // herdr-mods (spec 021): the nested-tabs strip showed this tab on purpose (a
      // terminal picked beside the chat); it stays until the person leaves it.
      if (shared("nested-tabs.chat-side")?.terminal === this.term) return;
      if (this.redirected === own.id) return;
      this.redirected = own.id;
      run("tab.select", { id: mine.tab });
      run("pane.focus", { pane: mine.pane });
      return;
    }
    this.redirected = null;
    // Once per few seconds: render runs again before the settle shows.
    if (!own.settled && term.status !== "blocked" && !(Date.now() - (this.settled?.[own.id] ?? 0) < 3000)) {
      this.settled = { [own.id]: Date.now() };
      run("tab.settle", { id: own.id });
    }
  }

  // ushi-naruse: Claude Code's suggested next message, which it draws only in its own
  // input line (never logged). Read from the screen while the agent waits and the
  // message box is empty; its "Try …" hints for a new session are not suggestions.
  // Plain text can't tell it from text typed into the terminal itself.
  readSuggestion(term, kind, cx) {
    const waiting = kind === "claude" && (term?.status === "idle" || term?.status === "done");
    if (!waiting || this.dialog) { if (this.suggestion) { this.suggestion = null; cx.notify(); } return; }
    if (this.input.value().trim() || this.readingSuggestion) return;
    this.readingSuggestion = true;
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["read", this.term]).catch(() => null);
        const line = (r?.stdout ?? "").split("\n").reverse().find((l) => /^❯[\s\u00a0]/.test(l) || l === "❯");
        const text = (line ?? "").replace(/^❯[\s\u00a0]*/, "").trim();
        const next = text && !/^Try ".*"$/.test(text) ? text : null;
        if (next !== this.suggestion) { this.suggestion = next; cx.notify(); }
      } finally { this.readingSuggestion = false; }
    });
  }

  acceptSuggestion(cx) {
    if (!this.suggestion) return;
    this.input.set_value(this.suggestion);
    // The cursor at the end, ready to add to it (UTF-16 offsets: a JS string's length).
    const end = this.input.value().length;
    this.input.set_selected_range({ start: end, end });
    this.input.focus();
    cx.notify();
  }

  check(cx) {
    this.checked = Date.now();
    this.resolveTerm();
    this.mapTerm(cx);
    const term = this.terminal();
    const mine = this.myPane();
    if (mine) this.pane = mine.pane;
    this.fixOwner(term, mine);
    this.traceCheck();
    this.keepAway();
    if (this.hideAtStart && mine && term?.state === "live") {
      this.hideAtStart = false;
      if (!this.termHidden(mine)) this.hideTerminal(mine, cx);
    }
    const kind = agentKind(term);
    this.readSuggestion(term, kind, cx);
    this.loadCmds(term, kind, cx);
    // A loop that went quiet has stopped (a reload of the mod ends its tasks
    // but keeps the chat): start it again rather than freeze the chat.
    const quiet = (since, ms) => Date.now() - (since ?? 0) > ms;
    if (kind && term?.status === "working" && (!this.streamLoop || quiet(this.streamLoop.beat, 10000))) this.follow(kind, cx);
    // A live reply whose loop is gone (a reload mid-turn ends the task, keeps the
    // chat) would stay forever: drop it once the agent has stopped a while.
    else if (this.stream && !["working", "blocked"].includes(term?.status) && (!this.streamLoop || quiet(this.streamLoop.beat, 10000)) && quiet(this.streamAt, 6000)) {
      this.streamShown();
      this.stream = null; this.streamRaw = null; this.running = null;
      cx.notify();
    }
    // After the machine slept, timers wake in any order: the log reader gets its 60 s
    // before it's taken for stopped.
    if (this.lastCheck && Date.now() - this.lastCheck > 10000) this.beat = Date.now();
    this.lastCheck = Date.now();
    if (this.file && kind && quiet(this.beat, 60000)) this.start(this.file, machineOf(this.term), kind, cx);
    if (this.locating && quiet(this.locating, 60000)) this.locating = null;
    const sig = term && kind ? `${kind}:${term.foreground?.pid}` : null;
    this.ticks++;
    if (sig && !this.locating && (sig !== this.sig || this.ticks % 3 === 0 || !this.file)) {
      this.locating = Date.now();
      cx.spawn(async (cx) => {
        try {
          const file = await locate(term, kind, this.file);
          this.sig = sig;
          if (file && file !== this.file) this.start(file, machineOf(this.term), kind, cx);
          this.missing = !file && !this.file;
        } catch (e) {
          this.error = String(e?.message ?? e);
        }
        this.locating = null;
        cx.notify();
      });
    }
    if (kind) this.loadCatalog(kind, machineOf(this.term), cx);

    // Questions only the terminal shows: a permission prompt, or one asked
    // before the agent reports anything (trusting a new folder). An agent that
    // already reports a status has started: until its log loads, its screen
    // is the conversation, and a numbered list there isn't a question.
    const started = ["working", "idle", "done"].includes(term?.status);
    if (term?.status === "blocked" || (term && !this.t && term.state === "live" && !started)) {
      this.idleAsk = null;
      cx.spawn(async (cx) => {
        const now = await this.readAsk(this.term);
        if (now === null || this.answering) return;
        this.authLost = AUTH_LOST.test(now);
        this.screen = this.authLost ? null : now;
        this.trustFolder();
        this.cacheShown(cx);
        cx.notify();
      });
    } else if (this.t && ["idle", "done"].includes(term?.status) && !this.panelLive()) {
      // A menu the agent opens on its own once a turn ends (an offer, a setup
      // form) doesn't report "blocked": only the screen shows it.
      // The screen only, never --lines: herdr-core reads an idle full-screen
      // app's history by scrolling it with the wheel and holds the person's
      // keys until it has scrolled back (stitch.rs). Claude Code's fullscreen
      // renderer is one: typing came through in ~1 s bursts (2026-11-28).
      cx.spawn(async (cx) => {
        const screen = await this.readAsk(this.term);
        if (screen === null || this.answering) return;
        const ask = menuAtBottom(screen);
        if (!ask && !this.idleAsk) return;
        if (!ask && this.error === ASK_FIRST) this.error = null;
        this.idleAsk = ask;
        this.screen = ask ? screen : null;
        cx.notify();
      });
    } else if (this.screen || this.authLost) {
      this.screen = null;
      this.idleAsk = null;
      this.authLost = false;
      cx.notify();
    }
  }

  // The folder was picked in the New chat form, so trusting it is already
  // decided: answer the agent's trust question for it, once, before it starts.
  // Only a "Yes ... trust" choice; permission prompts are left to the person.
  trustFolder() {
    if (!this.started || this.trusted || this.t) return;
    const q = parsePrompt(this.screen, this.agentKind());
    const yes = q ? q.options.findIndex((o) => /^(yes\b.*\btrust|trust and continue)/i.test(o)) : -1;
    if (yes < 0) return;
    this.trusted = true;
    this.screen = null;
    hc(["keys", this.term, ...choose(q.selected, yes)]);
  }

  // The agent's screen, read for its question. Reads can finish out of order: only the
  // last one asked for counts (null for the others, a failed read, or a chat that moved
  // to another terminal meanwhile).
  async readAsk(term) {
    const seq = (this.screenSeq = (this.screenSeq ?? 0) + 1);
    const r = await hc(["read", term]).catch(() => null);
    if (!r || seq !== this.screenSeq || term !== this.term) return null;
    return r.stdout.replace(/\s+$/, "");
  }

  // While the agent is blocked, its question is read every 350 ms (check() reads every
  // 2 s): a new prompt, or one answered in the terminal itself, shows within a moment.
  // Started from render on the change to "blocked"; a loop a reload stopped restarts.
  askWatch(cx) {
    if (this.terminal()?.status !== "blocked" || (this.askLoop && Date.now() - this.askLoop.beat < 5000)) return;
    const loop = (this.askLoop = { beat: Date.now() });
    cx.spawn(async (cx) => {
      while (this.askLoop === loop && this.terminal()?.status === "blocked") {
        loop.beat = Date.now();
        const now = this.answering ? null : await this.readAsk(this.term);
        if (now !== null && now !== this.screen && !this.answering && this.askLoop === loop) {
          this.authLost = AUTH_LOST.test(now);
          this.screen = this.authLost ? null : now;
          this.trustFolder();
          cx.notify();
        }
        await cx.sleep(350);
      }
      if (this.askLoop === loop) this.askLoop = null;
    });
  }

  // Reads the session log into a new transcript. The chat keeps showing the one it has
  // until the new one's first read is in, then swaps (no blank chat while it loads).
  // The same log read again (a reader restarted) keeps the scroll and what's open;
  // another log (a /clear, another session) starts at the bottom.
  start(file, on, kind, cx) {
    const gen = ++this.gen;
    const same = file === this.file && this.t?.kind === kind;
    // Another log starts at the usual window again (spec 032 R2).
    if (file !== this.file) this.window = null;
    this.file = file;
    const t = new Transcript(kind);
    if (!this.t) this.t = t;
    let swapped = this.t === t;
    const swap = () => {
      if (!same) {
        this.liveIds = {};
        this.liveShown = false;
        this.limit = PAGE; this.grownBy = 0; this.seenCount = null;
        this.toBottom();
      }
      this.t = t;
      swapped = true;
    };
    this.error = null;
    this.followTasks(gen, on, cx);
    const tail = new Tail(file, on, this.window ?? TAIL_BYTES);
    const dir = file.slice(0, Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")));
    this.beat = Date.now();
    cx.spawn(async (cx) => {
      while (gen === this.gen) {
        this.beat = Date.now();
        try {
          const lines = await tail.read();
          if (gen !== this.gen) return;
          // The log shrank or was replaced: read it again from the start.
          if (tail.replaced) return this.start(file, on, kind, cx);
          this.truncated = tail.truncated;
          for (const l of lines) t.feed(l);
          if (!swapped) { swap(); this.grew = true; this.cacheShown(cx); cx.notify(); }
          if (lines.length) {
            this.grew = true;
            this.cacheShown(cx);
            this.nameSpace();
            this.nameTab();
            this.keepEffort();
            this.notifyShown(cx);
          }
          if (this.error) { this.error = null; cx.notify(); }
        } catch (e) {
          this.error = String(e?.message ?? e);
          cx.notify();
        }
        const busy = this.tasksBusy;
        if (on) await sleep(cx, 1500);
        else {
          const w = (this.watches[dir] ??= watchFolder(dir).catch(() => sleep(cx, 3000)).finally(() => {
            if (this.watches[dir] === w) delete this.watches[dir];
          }));
          await Promise.race([w, sleep(cx, busy ? 2000 : 15000)]);
        }
      }
    });
  }

  // ushi-naruse (spec 009): subagents' and scripts' progress, every 2 s, in a loop of
  // its own: reading several (on another machine, an ssh round trip each) used to hold
  // up the conversation's own log, read in the same loop.
  followTasks(gen, on, cx) {
    cx.spawn(async (cx) => {
      while (gen === this.gen) {
        const busy = await this.readTasks(on).catch(() => false);
        if (gen !== this.gen) return;
        this.tasksBusy = busy;
        if (busy) cx.notify();
        await sleep(cx, 2000);
      }
    });
  }

  // ushi-naruse (spec 009): reads what running subagents and background scripts have
  // done (their logs and output files, on the agent's machine), and a finished
  // script's output once its row is opened, all at once. True while anything runs.
  async readTasks(on) {
    const t = this.t;
    if (!t || t.kind !== "claude" || !this.file) return false;
    const dir = this.file.replace(/\.jsonl$/, "") + "/subagents";
    const working = this.terminal()?.status === "working";
    let busy = false;
    const jobs = [];
    for (const e of t.entries) {
      if (e.kind !== "tools") continue;
      for (const i of e.items) {
        const agent = i.name === "Agent" || i.name === "Task";
        if (agent && (i.bg ? i.bg.status === "running" : i.result === null && working)) {
          busy = true;
          jobs.push(this.followSubagent(i, dir, on));
        }
        if (i.bg?.kind !== "shell" || !i.bg.output) continue;
        if (i.bg.status === "running") {
          busy = true;
          jobs.push(this.readOutput(i, on));
        } else if (this.open.has(e.key) && !this.outputs[i.id]?.final) {
          jobs.push(this.readOutput(i, on).then(() => { if (this.outputs[i.id]) this.outputs[i.id].final = true; }));
        }
      }
    }
    // One read per task per round (a task's Tail is never read twice at once).
    await Promise.all(jobs.map((j) => j.catch(() => {})));
    return busy;
  }

  async followSubagent(i, dir, on) {
    let s = this.subs[i.id];
    if (!s) {
      const file = i.bg?.task ? `${dir}/agent-${i.bg.task}.jsonl` : await subagentLog(dir, i.id, on);
      if (!file) return;
      s = this.subs[i.id] = { tail: new Tail(file, on), tools: 0, last: null };
    }
    try {
      const p = subagentProgress(await s.tail.read(), summarize);
      s.tools += p.tools;
      if (p.last) s.last = p.last;
    } catch { /* not written yet: next time */ }
  }

  async readOutput(i, on) {
    const r = await onAgent(on, 'tail -n 30 "$1"', "Get-Content -LiteralPath $args[0] -Tail 30 -Encoding UTF8", [i.bg.output]);
    if (r.code === 0) this.outputs[i.id] = { lines: lastLines(r.stdout, 30), final: false };
  }

  // ushi-naruse (spec 009 R8): asks Claude to stop a background task (its TaskStop),
  // once; busy or not, Claude reads the message at its next step.
  stopTask(i, cx) {
    if (i?.bg?.status !== "running" || this.stopping.has(i.id)) return;
    this.stopping.add(i.id);
    this.deliverCommand(stopMessage(i), cx);
  }

  // What a running row says it is doing: a subagent's tool count and latest step,
  // a script's last line of output.
  progressOf(i) {
    if (i.bg && i.bg.status !== "running") return null;
    if (this.stopping.has(i.id)) return "stopping…";
    const s = this.subs[i.id];
    if (s && (i.bg || i.result === null)) {
      const step = s.last ? ` · ${s.last.name}${s.last.summary ? " " + s.last.summary : ""}` : "";
      return `${s.tools} tool use${s.tools === 1 ? "" : "s"}${step}`;
    }
    const out = this.outputs[i.id]?.lines;
    return i.bg?.kind === "shell" && out?.length ? out[out.length - 1] : null;
  }

  // The working line over the message box: Claude Code's spinner word and what it
  // reports it is doing. When that is background work ("1 shell still running") or the
  // chat knows of some, a click opens the dialog of what runs in the background
  // (shellsDialog).
  workingLine(term, t) {
    const said = term.report?.msg, verb = this.verb ? `${this.verb}…` : null;
    const msg = said && verb ? `${verb} · ${said}` : said || verb || "Working…";
    const known = this.t?.background().length ?? 0;
    const opens = known > 0 || /\b(still running|shells?|background)\b/i.test(msg);
    return h_flex().id("working-line").w_full().max_w(COLUMN).px(6).gap(8).items_center().text_size(tsz(12)).text_color(t.muted)
      .when(opens, (el) => el.cursor_pointer().rounded(6).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Show what runs in the background").on_click((_e, cx) => { this.shells = true; this.sdOff = 0; cx.notify(); }))
      .child(div().flex_none().text_color(t.working).frames(SPINNER, 90))
      .child(div().flex_1().min_w(0).truncate().child(msg))
      .when(opens, (el) => el.child(div().flex_none().text_color(t.dim).child("details")));
  }

  // A dialog over the chat: each background shell and agent, its command, how long it
  // has run, its latest output (or the agent's latest step), with Show in chat and Stop.
  shellsDialog(t) {
    const list = this.t?.background() ?? [];
    const now = Date.now();
    const mono = settings().font_family;
    const close = (cx) => { this.shells = false; cx.notify(); };
    const copy = (text, cx) => cx.spawn(async () => {
      if (!(await copyText(text))) return notify({ title: "No clipboard tool", body: "Install wl-clipboard or xclip to copy", level: "warning", timeout: 4000 });
      notify({ title: "Copied", timeout: 1200 });
    });
    const button = (id, label, tip, action, danger) => div().id(id).flex_none().px(10).py(4).rounded(6).cursor_pointer()
      .border_1().border_color(t.border).text_size(tsz(12)).text_color(t.muted).tooltip(tip)
      .hover((s) => s.bg(t.hover).text_color(danger ? t.blocked : t.foreground)).on_click(action).child(label);
    const row = ({ item, key }) => {
      const shell = item.bg.kind === "shell";
      const stopping = this.stopping.has(item.id);
      const command = shell ? commandOf(item.input) : item.input?.prompt ?? "";
      const out = shell ? this.outputs[item.id]?.lines ?? [] : [];
      const progress = shell ? null : this.progressOf(item);
      return v_flex().flex_none().gap(6).p(12).rounded(10).border_1().border_color(t.border).bg(t.background)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_none().text_color(t.working).frames(SPINNER, 90))
          .child(div().flex_none().px(6).rounded(4).bg(t.raised).text_size(tsz(11)).text_color(t.dim).child(shell ? "shell" : "agent"))
          .child(div().flex_1().min_w(0).truncate().font_semibold().child(item.summary || item.name))
          .child(div().flex_none().text_size(tsz(11.5)).text_color(t.dim).child(stopping ? "stopping…" : elapsed(now - (item.bg.started ?? now)))))
        // A long command scrolls in its own box.
        .when(Boolean(command), (el) => el.child(div().id(`sd-cmd-${item.id}`).max_h(140).overflow_y_scrollbar().px(10).py(6).rounded(6).bg(t.surface)
          .text_size(tsz(11.5)).text_color(t.foreground).when(Boolean(mono), (d) => d.font_family(mono)).child(command)))
        .when(Boolean(progress), (el) => el.child(div().text_size(tsz(12)).text_color(t.dim).child(progress)))
        .when(shell, (el) => el.child(v_flex().px(10).py(6).rounded(6).bg(t.surface).text_size(tsz(11)).text_color(t.muted)
          .when(Boolean(mono), (d) => d.font_family(mono))
          .when(!out.length, (d) => d.child(div().text_color(t.dim).child("No output yet")))
          .children(out.slice(-12).map((l) => div().truncate().child(l || " ")))))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(tsz(11)).text_color(t.dim)
            .child([item.bg.task && `task ${item.bg.task}`, item.bg.output].filter(Boolean).join(" · ")))
          .when(Boolean(command), (el) => el.child(button(`sd-copy-${item.id}`, "Copy", shell ? "Copy the command" : "Copy the agent's prompt",
            (_e, cx) => copy(command, cx))))
          .child(button(`sd-show-${item.id}`, "Show in chat", "Close this and open its row in the chat",
            (_e, cx) => { this.open.add(key); this.seek = key; close(cx); }))
          .when(!stopping, (el) => el.child(button(`sd-stop-${item.id}`, "Stop", "Asks Claude to stop it",
            (_e, cx) => { this.stopTask(item, cx); cx.notify(); }, true))));
    };
    const msg = this.terminal()?.report?.msg;
    // The list scrolls within 80 % of the chat's height, less the title row. It scrolls
    // itself, as the chat does (an offset and the wheel): sizes come zoomed, drawing
    // zooms again, so they are divided by the zoom.
    const z = Number(settings()?.zoom) || 1;
    const maxH = Math.max(160, 0.8 * (this.rootSize?.height ?? 800) / z - 48);
    const contentH = this.sdContentH ?? maxH * z;
    const viewH = Math.min(contentH / z, maxH);
    const room = Math.max(0, contentH - viewH * z);
    this.sdOff = Math.max(0, Math.min(this.sdOff ?? 0, room));
    return div().id("shells-backdrop").absolute().top(0).left(0).right(0).bottom(0).bg("#00000088")
      .flex().flex_col().items_center().justify_center().p(32)
      .on_mouse_down("left", (_e, cx) => close(cx))
      .child(v_flex().id("shells-dialog").w_full().max_w(760).rounded(12)
        .border_1().border_color(t.border).bg(t.popover).text_color(t.foreground).text_size(tsz(13)).shadow_lg()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(h_flex().flex_none().px(16).py(10).gap(8).items_center().border_b(1).border_color(t.border)
          .child(div().flex_1().font_semibold().child(`Running in the background${list.length ? ` (${list.length})` : ""}`))
          .child(div().id("shells-close").flex_none().px(6).py(2).rounded(5).cursor_pointer().text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Close (Esc)").on_click((_e, cx) => close(cx)).child("×")))
        .child(div().id("shells-list").relative().w_full().h(viewH).overflow_hidden()
          .on_scroll_wheel((e, cx) => { this.sdOff = Math.max(0, Math.min((this.sdOff ?? 0) - e.delta.y, room)); cx.stop_propagation(); cx.notify(); })
          .child(v_flex().id("shells-content").absolute().top(-this.sdOff / z).left(0).right(0).p(12).gap(10)
            .on_size_change((size, cx) => { if (size.height !== this.sdContentH) { this.sdContentH = size.height; cx.notify(); } })
            .when(!list.length, (el) => el.child(div().text_size(tsz(12.5)).text_color(t.dim)
              .child(`${msg ? `Claude Code says "${msg}", but` : "Nothing runs in the background that"} this chat doesn't know of it: it wasn't started by a tool call in this conversation's log.`)))
            .children(list.map(row)))
          // Its scrollbar: where the view is in the list, and how much of it shows.
          .when(room > 0, (el) => el.child(div().absolute().right(3).w(5).opacity(0.7).child(bar(180)) // ANIM-REDRAW:
            .top((this.sdOff / contentH) * viewH).h(Math.max(24, (viewH * viewH * z) / contentH))))));
  }

  // ushi-naruse (spec 009): what runs in the background, above the message box.
  backgroundStrip(t) {
    if (!this.t || this.terminal()?.state !== "live") return null;
    const list = this.t.background();
    if (!list.length) return null;
    const now = Date.now();
    return h_flex().w_full().justify_center().child(h_flex().w_full().max_w(COLUMN).px(6).gap(6).items_center()
      .text_size(tsz(12)).text_color(t.muted)
      .child(div().id("bg-details").flex_none().px(4).rounded(6).cursor_pointer().text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Details of what runs in the background")
        .on_click((_e, cx) => { this.shells = true; this.sdOff = 0; cx.notify(); }).child(`Background ${list.length}`))
      .children(list.slice(0, 3).map(({ item, key }) => h_flex().min_w(0).items_center().rounded(8).bg(t.surface)
        .child(h_flex().id(`bg-${item.id}`).min_w(0).gap(6).pl(8).pr(4).py(3).rounded(8).cursor_pointer().hover((s) => s.bg(t.hover))
          .tooltip("Show it in the chat")
          .on_click((_e, cx) => { this.open.add(key); this.seek = key; cx.notify(); })
          .child(div().flex_none().text_color(t.working).frames(SPINNER, 90))
          .child(div().flex_none().text_color(t.dim).child(item.bg.kind === "agent" ? "agent" : "script"))
          .child(div().min_w(0).truncate().child(item.summary || item.name))
          .child(div().flex_none().text_color(t.dim).child(this.stopping.has(item.id) ? "stopping…" : elapsed(now - (item.bg.started ?? now)))))
        // Stop: Claude is asked to stop it (R8).
        .when(!this.stopping.has(item.id), (el) => el.child(div().id(`bg-stop-${item.id}`).flex_none().px(6).py(3).rounded(8)
          .cursor_pointer().text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.blocked))
          .tooltip("Stop (asks Claude to stop it)")
          .on_click((_e, cx) => { this.stopTask(item, cx); cx.notify(); })
          .child("×")))))
      .when(list.length > 3, (el) => el.child(div().flex_none().text_color(t.dim).child(`+${list.length - 3} more`))));
  }

  /** Brings the row `this.seek` into view through the scroll handle. */
  seekRow(shown, rowIndex) {
    const i = shown.findIndex((e) => e.key === this.seek);
    if (i < 0) return;
    this.chatScroll.scroll_to_item(rowIndex(i));
    this.stick = false;
    this.seek = null;
  }

  // A space this chat started is named after the conversation.
  nameSpace() {
    if (!this.started || this.named || !this.t?.title) return;
    const id = this.label("space");
    if (!id) return;
    this.named = true;
    if (!spaces().find((s) => s.id === id)?.named) run("space.rename", { id, name: this.t.title.slice(0, 40) });
  }

  // herdr-mods (spec 027): the chat's tab is named after the conversation (Claude
  // Code's ai-title), unless someone renamed it: only a tab still named as it was
  // opened (tabName), or as this last named it, is renamed.
  /** The conversation's name from the agent's terminal title: Codex's "name | folder", OpenCode's "OC | name". */
  agentTitle() {
    const k = this.terminal();
    const raw = String(k?.title ?? "").replace(/^(?:\[ [!.] \] |[^\p{L}\p{N}\p{Ps}\p{Pi}])+/u, "").trim();
    const name = (/^OC \| /.test(raw) ? raw.slice(5) : raw.includes(" | ") ? raw.slice(0, raw.lastIndexOf(" | ")) : raw).trim();
    const folder = String(k?.cwd ?? "").split("/").pop();
    const generic = !name || /^[~/]/.test(name) || name === folder || name.includes("@")
      || /^(codex|opencode|claude( code)?|oc|new session\b.*)$/i.test(name) || name === k?.program?.name;
    return generic ? null : name;
  }

  nameTab() {
    const title = (this.t?.title ?? this.agentTitle())?.trim().slice(0, 40);
    const last = this.tabTitled ?? this.terminal()?.labels?.[TAB_TITLE] ?? null;
    if (!title || title === last) return;
    const id = this.myPane()?.tab;
    const tab = id && spaces().flatMap((s) => s.tabs ?? []).find((x) => x.id === id);
    if (!tab || (tab.name !== this.tabName && tab.name !== last && !/^\d+$/.test(tab.name ?? ""))) return;
    this.tabTitled = title;
    hc(["label", this.term, `${TAB_TITLE}=${title}`]).catch(() => {});
    if (tab.name !== title) run("tab.rename", { id, name: title });
  }

  keptEffort() {
    const m = /^(.+):(\w+)$/.exec(this.terminal()?.labels?.[EFFORT_LABEL] ?? "");
    return m && m[1] === sessionOf(this.file) ? m[2] : null;
  }

  keepEffort() {
    const sid = sessionOf(this.file), effort = this.chosen?.effort ?? this.t?.effort;
    if (!sid || !effort || this.t?.kind !== "claude") return;
    const value = `${sid}:${effort}`;
    if (value === this.effortKept || value === this.terminal()?.labels?.[EFFORT_LABEL]) return;
    this.effortKept = value;
    hc(["label", this.term, `${EFFORT_LABEL}=${value}`]).catch(() => {});
  }

  userCount() {
    return (this.t?.entries ?? []).filter((e) => e.kind === "user").length;
  }

  // Sent messages leave the queue once the log records them: a user message
  // added since, with the same text (files only: any new one).
  settle() {
    const users = (this.t?.entries ?? []).filter((e) => e.kind === "user");
    // One the log never matched goes once the agent has been idle a while.
    const busy = ["working", "blocked"].includes(this.terminal()?.status);
    this.pending = this.pending.filter((p) => busy || Date.now() - p.at < 15000);
    const used = new Set();
    this.pending = this.pending.filter((p) => {
      const i = users.findIndex((u, n) => n >= p.users && !used.has(n) && (p.text ? Boolean(u.text?.includes(p.text.slice(0, 60))) : true));
      if (i < 0) return true;
      used.add(i);
      return false;
    });
  }

  // Whether Claude Code still holds this message in its queue (its log says).
  inQueue(p) {
    return (this.t?.queued() ?? []).some((q) => (p.text ? q.includes(p.text.slice(0, 60)) : q !== ""));
  }

  // Claude Code's own queue keys. A queued message steers by itself: Claude
  // reads it at its next step. ctrl+enter stops the turn and sends it now; up
  // takes every queued message back into its input, which is cleared line by
  // line here, and they come back to the message bar to edit.
  sendNow() {
    hc(["keys", this.term, "ctrl+enter"]);
  }

  editQueued() {
    const taken = (this.t?.queued() ?? []).filter(Boolean);
    const lines = taken.join("\n").split("\n").length;
    hc(["keys", this.term, "up", ...Array(lines).fill(["ctrl+u", "backspace"]).flat()]);
    this.pending = this.pending.filter((x) => !this.inQueue(x));
    if (this.t) this.t.queue = [];
    const draft = this.input.value().trim();
    this.input.set_value([...taken, draft].filter(Boolean).join("\n"));
    this.input.focus();
  }

  queued(p, i, t) {
    const status = this.terminal()?.status;
    const claude = (this.t?.kind ?? agentKind(this.terminal())) === "claude";
    const waiting = (status === "working" || status === "blocked") && this.inQueue(p);
    const side = Math.max(18, Math.round((this.width - COLUMN) / 2) + 16);
    const max = Math.max(120, Math.floor((this.width - 2 * side) * 0.85));
    const longest = Math.max(0, ...p.text.split("\n").map((l) => l.length));
    const w = Math.min(max, Math.max(200, Math.ceil(longest * 7.6 * SCALE) + 32));
    const act = (id, label, fn) => div().id(id).px(8).py(2).rounded(6).cursor_pointer().text_color(t.foreground)
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { fn(); cx.notify(); }).child(label);
    const bubble = userBubble(14, t); // ANIM-REDRAW:
    return v_flex().w_full().items_start().gap(4).child(
      v_flex().w(w).flex_none().gap(6).px(14).py(10).rounded(14).relative().bg(bubble.bg).when(Boolean(bubble.under), (el) => el.child(bubble.under)).opacity(0.75) // ANIM-REDRAW:
        .when(p.files > 0, (el) => el.child(div().text_size(tsz(12)).text_color(t.dim).child(`${p.files} file${p.files > 1 ? "s" : ""} attached`)))
        .when(Boolean(p.text), (el) => el.child(this.markdown(`pending-${i}`, emojify(p.text))))
        .when(Boolean(bubble.over), (el) => el.child(bubble.over))) // ANIM-REDRAW:
      .child(h_flex().gap(4).items_center().text_size(tsz(11.5)).text_color(t.dim)
        // Codex doesn't queue: a message sent while it works goes straight into
        // the running turn as guidance, so there's nothing to send now or edit.
        .child(div().pr(4).child(waiting && claude ? "Steering · read at its next step"
          : !claude && (status === "working" || status === "blocked") ? "Steering · added to the running turn" : "Sending…"))
        .when(waiting && claude, (el) => el
          .child(act(`send-now-${i}`, "Send now", () => this.sendNow()))
          .when(Boolean(p.text), (el) => el.child(act(`edit-q-${i}`, "Edit", () => this.editQueued())))));
  }

  shown() {
    let ents = this.t?.entries ?? [];
    // Searching: only what matches, the newest 200.
    const q = this.searching ? this.search.value().trim().toLowerCase() : "";
    if (q) {
      const text = (e) => [e.text, e.title, ...(e.items ?? []).flatMap((i) => [i.name, i.summary, i.result])].filter(Boolean).join("\n").toLowerCase();
      ents = ents.filter((e) => text(e).includes(q));
      this.matches = ents.length;
      return { start: Math.max(0, ents.length - 200), ents };
    }
    // Scrolled up, no row drops off the top as new ones arrive: the content's height
    // then changes only by what was added below, which on_size_change makes up for,
    // so what's being read stays put. Back at the bottom (where nothing above shows
    // or moves), those extra rows go again.
    const n = ents.length;
    if (this.off > 0 && this.seenCount != null && n > this.seenCount) { this.limit += n - this.seenCount; this.grownBy = (this.grownBy ?? 0) + n - this.seenCount; }
    else if (this.off <= 0 && this.grownBy) { this.limit = Math.max(PAGE, this.limit - this.grownBy); this.grownBy = 0; }
    this.seenCount = n;
    return { start: Math.max(0, n - this.limit), ents };
  }

  openSearch(cx) {
    this.searching = true;
    this.search.focus();
    cx.notify();
  }

  closeSearch(cx) {
    this.searching = false;
    this.search.set_value("");
    this.toBottom();
    this.input.focus();
    cx.notify();
  }

  // Images are drawn from Herdr's folder, so the shown ones are copied there first.
  cacheShown(cx) {
    const { start, ents } = this.shown();
    for (const e of ents.slice(start)) {
      for (const img of [...(e.images ?? []), ...(e.items ?? []).flatMap((i) => i.images)]) this.cache(img, cx);
      if (e.kind === "assistant") for (const img of articleImages(e.text)) this.cache(img, cx);
      // ushi-naruse: Mermaid diagrams in replies, drawn as the viewer draws them.
      if ((e.kind === "assistant" || e.kind === "thinking") && /mermaid/i.test(e.text ?? "")) {
        for (const part of splitCode(e.text)) if (part.lang?.toLowerCase() === "mermaid") this.drawDiagram(part.code, cx);
      }
    }
    // And in a question the agent asks (spec 025).
    const asking = this.screen ? this.asked(parsePrompt(this.screen, this.agentKind()))?.question : null;
    if (asking && /mermaid/i.test(asking)) for (const part of splitCode(asking)) if (part.lang?.toLowerCase() === "mermaid") this.drawDiagram(part.code, cx);
  }

  // A diagram's state by its text and theme: { drawing } | { rel, abs, w, h } | { failed }.
  diagramKey(source) {
    return hash(`${mermaidTheme(theme().background)}\n${source}`);
  }

  // Draws a Mermaid diagram with mmdc into the chat's data folder (cached by key), at
  // scale 2: shown at half its pixels.
  drawDiagram(source, cx) {
    if ((this.diagrams ??= {})[this.diagramKey(source)]) return;
    cx.spawn(async (cx) => { await this.diagramFile(source); cx.notify(); });
  }

  // A Mermaid diagram drawn into the cache, once: { rel, abs, w, h }, { failed }, or
  // null while another call draws it. Awaited by an export (spec 026).
  async diagramFile(source) {
    const key = this.diagramKey(source), look = mermaidTheme(theme().background);
    const had = (this.diagrams ??= {})[key];
    if (had) return had.drawing ? null : had;
    this.diagrams[key] = { drawing: true };
    const [program, args] = WINDOWS ? powershell(MERMAID_WINDOWS, win(`${appHome()}/${CACHE}`), key, look, source)
      : ["sh", ["-c", MERMAID_SH, "mermaid", `${appHome()}/${CACHE}`, key, look, source]];
    const r = await exec(program, args, { timeout: 30000 })
      .catch((e) => ({ code: 1, stdout: "", stderr: "", error: String(e?.message ?? e) }));
    if (r.code !== 0) this.diagrams[key] = { failed: mermaidFailure(r) };
    else {
      const rel = `${CACHE}/${r.stdout.trim().split("\n").pop()}`, abs = `${appHome()}/${rel}`;
      const size = (await imageSize(abs).catch(() => null)) ?? { w: 1280, h: 720 };
      this.diagrams[key] = { rel, abs, w: size.w / 2, h: size.h / 2 };
    }
    return this.diagrams[key];
  }

  cache(img, cx) {
    img.ref ??= img.data ? hash(img.data.slice(0, 8192) + img.data.length) : hash(img.path);
    if (this.images[img.ref]) return;
    cx.spawn(async (cx) => { await this.cachePicture(img); cx.notify(); });
  }

  // A picture copied into the cache, once: { rel, abs, w, h }, "failed", or "pending"
  // while another call copies it. Awaited by an export (spec 026).
  async cachePicture(img) {
    img.ref ??= img.data ? hash(img.data.slice(0, 8192) + img.data.length) : hash(img.path);
    if (this.images[img.ref]) return this.images[img.ref];
    this.images[img.ref] = "pending";
    try {
      const ext = img.ext ?? (img.path.split(".").pop() || "png").toLowerCase();
      const rel = `${CACHE}/${img.ref}.${ext}`, abs = `${appHome()}/${rel}`;
      if (img.data) await writeBase64(abs, img.data);
      else if (!(await copyPath(img.path, abs))) throw new Error("copy failed");
      const { w, h } = (await imageSize(abs)) ?? { w: 320, h: 240 };
      this.images[img.ref] = { rel, abs, w, h };
    } catch {
      this.images[img.ref] = "failed";
    }
    return this.images[img.ref];
  }

  /** Notes when this chat's folder is on an arc checkout that isn't mounted (local chats only). */
  checkMount(cx) {
    const term = this.t;
    if (!term || this.dialog || machineOf(this.term) || this.mountChecking) return;
    this.mountChecking = true;
    cx.spawn(async (cx) => {
      const m = await unmountedFor(term.foreground?.cwd ?? term.cwd ?? null).catch(() => null);
      this.mountChecking = false;
      if ((m?.root ?? null) === (this.unmounted?.root ?? null)) return;
      this.unmounted = m;
      cx.notify();
    });
  }

  /** Takes the message box's place while the chat's checkout is unmounted. */
  mountBanner(t) {
    const command = mountCommand(this.unmounted);
    return v_flex().w_full().max_w(COLUMN).p(14).gap(10).rounded(14).border_1().border_color(t.blocked).bg(t.background)
      .child(div().text_size(tsz(13.5)).font_semibold().text_color(t.blocked).child(`${this.unmounted.root.replace(home(), "~")} is not mounted`))
      .child(div().text_size(tsz(12.5)).text_color(t.muted)
        .child("This chat works in that arc checkout, so it can't take messages until the checkout is mounted again. Run:"))
      .child(div().px(10).py(6).rounded(8).bg(t.raised).font_family(settings().font_family).text_size(tsz(12.5)).text_color(t.foreground).child(command))
      .child(h_flex().gap(8)
        .child(this.button("mount-copy", "Copy command", (_e, cx) => { cx.write_to_clipboard(command); notify({ title: "Copied", body: command, timeout: 1500 }); }, t, true))
        .child(this.button("mount-term", "Show terminal", (_e, cx) => this.showTerminal(cx), t)));
  }

  send(cx) {
    if (this.unmounted) return;
    const menu = this.slash();
    if (menu) return this.choose(menu.pickable[menu.sel], cx);
    const mm = this.mentionMenu();
    if (mm?.items.length) return this.pickMention(mm.items[mm.sel], cx);
    const em = this.emojiMenu();
    if (em) return this.pickEmoji(em.items[em.sel], cx);
    // ushi-naruse: with a terminal panel open, a /command closes it first and then runs
    // (typed into the open dialog it would be its input: a second /login interrupted the
    // first); other text (a code /login asks for) goes to its prompt, pasted and entered;
    // an empty box presses Enter.
    const typedNow = this.input.value().trim();
    if (this.panel?.seen && typedNow) {
      if (typedNow.startsWith("/")) {
        this.panelKeys("esc");
        this.panel = null;
        cx.spawn(async (cx) => { await cx.sleep(600); this.send(cx); cx.notify(); });
        return cx.notify();
      }
      this.input.set_value("");
      this.panel.gone = 0; this.panel.at = Date.now();
      hc(["send", this.term, typedNow]);
      return cx.notify();
    }
    if (this.panelLive()) { this.input.set_value(""); this.panelKeys("enter"); return cx.notify(); }
    const text = emojify(this.input.value().trim());
    const cmd = this.dialog ? null : this.typedCommand();
    if (cmd) this.used(cmd.name);
    // /btw and /side never reach the agent: they open the side chat.
    const aside = !this.dialog && /^\/(?:btw|side)(?:\s+([\s\S]*))?$/.exec(text);
    if (aside) {
      this.input.set_value("");
      this.openSide(aside[1]?.trim() ?? "", cx);
      return cx.notify();
    }
    if (cmd?.action && this.hostCommand(cmd, text.replace(/^\/\S+\s*/, ""), cx)) return cx.notify();
    const files = this.attach.map((a) => a.path);
    if (this.dialog) return this.startChat(text, files, cx);
    if (this.idleAsk) { this.error = ASK_FIRST; return cx.notify(); }
    // A lone "/" would open the terminal's own menu and run its first command.
    if (!this.term || ((!text || text === "/") && !files.length)) { if (!files.length) this.input.set_value(""); return; }
    this.input.set_value("");
    this.attach = [];
    this.recall = null;
    this.toBottom();
    // Slash commands and ! lines are logged as notes, not messages: no bubble for them.
    if (!/^[\/!]/.test(text)) this.pending.push({ text, files: files.length, users: this.userCount(), at: Date.now() });
    cx.spawn(async (cx) => this.deliver(text, files, cx));
    // A command that opens a picker or panel there: show it here, live.
    if (cmd?.picker || /^\/\S+/.test(text)) this.openPanel(text, cx, !cmd?.picker);
    cx.notify();
  }

  async deliver(text, files, cx) {
    if (this.unmounted) return;
    const paths = [];
    for (const f of files) {
      // An agent on another machine needs the file there.
      if (machineOf(this.term)) {
        const r = await hc(["put", this.term, f]);
        paths.push((r.code === 0 && landedPath(r.stdout)) || f);
      } else paths.push(f);
    }
    const message = [...paths.map(shellEscape), text].filter(Boolean).join(" ");
    if (!message) return;
    // ushi-naruse: text in the agent's input line (a suggestion, or something typed in
    // the terminal itself) would be sent in front of the message: empty the line first.
    if (this.suggestion) { this.suggestion = null; await hc(["keys", this.term, "ctrl+u"]).catch(() => null); }
    const r = await hc(["send", ...(this.authLost ? ["--force"] : []), this.term, message]);
    this.error = r.code === 0 ? null : r.stderr.trim() || "send failed";
    cx.notify();
  }

  // Starts the picked agent in a new space, with a chat pane over its terminal.
  startChat(text, files, cx) {
    const { kind, machine } = this.cfg;
    const cat = this.loadCatalog(kind, machine, cx);
    const model = this.cfg.model ?? cat.model, effort = this.cfg.effort ?? cat.effort;
    const folder = this.cfg.folder || this.defaultFolder(machine);
    if (this.starting) return;
    if (machine && files.length) { this.error = "Attach files once the chat has started"; return cx.notify(); }
    this.starting = true;
    this.error = null;
    cx.spawn(async (cx) => {
      try {
        const task = [...files.map(shellEscape), text].filter(Boolean).join(" ");
        const recent = (shared("chat.recent") ?? []).filter((x) => !(x.folder === folder && x.machine === machine));
        setShared("chat.recent", [{ folder, machine }, ...recent].slice(0, 6));
        setShared("chat.kind", kind);
        const spec = { folder, machine: machine ?? "", argv: launchArgv(kind, model, effort), ...(task ? { task } : {}) };
        await newSpace(spec, { started: true, model, effort });
        closeOverlay(props().overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.starting = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  // The shown space's folder when it's on that machine, else the home folder there.
  defaultFolder(machine) {
    const s = activeSpace();
    return s && (s.machine ?? null) === machine && s.folder ? s.folder : machine ? "" : home();
  }

  // Opens a chat beside an agent that's already running.
  openBeside(address, cx) {
    cx.spawn(async (cx) => {
      try {
        const pane = panes().find((p) => p.terminal === address)?.pane;
        if (!pane) throw new Error("That agent has no pane to open beside");
        run("pane.focus", { pane });
        const id = await chatIdFor(address);
        await herdr("pane.split", { direction: "right", pane, mod: "ushi-naruse", props: { terminal: address, ...(id ? { id } : {}) } });
        closeOverlay(props().overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  // Switches the running session's model or effort.
  applyModel(model, effort, cx) {
    const kind = this.t?.kind ?? agentKind(this.terminal());
    if (!kind || this.switching) return;
    const cur = this.current();
    this.switching = true;
    cx.spawn(async (cx) => {
      try {
        // Claude resets effort to the new model's default; send it too.
        const m = model && model !== cur.model ? model : kind === "codex" ? cur.model : null;
        const e = effort ?? cur.effort;
        await switchModel(this.term, kind, m, e, machineOf(this.term), (ms) => sleep(cx, ms));
        this.chosen = { model: model ?? cur.model, effort: e ?? cur.effort, logged: this.t?.model, loggedEffort: this.t?.effort };
        this.keepEffort();
      } catch (err) {
        this.error = String(err?.message ?? err);
      }
      this.switching = false;
      cx.notify();
    });
    cx.notify();
  }

  // The running session's model and effort: what was picked here, else what the log says.
  // The agent in the terminal: "claude", "codex" or null (questions are read by it, spec 030).
  agentKind() {
    return this.t?.kind ?? agentKind(this.terminal());
  }

  current() {
    const kind = this.t?.kind ?? agentKind(this.terminal());
    const cat = kind ? this.loadCatalogCached(kind, machineOf(this.term)) : null;
    // A model change in the terminal itself shows up in the log and wins.
    if (this.chosen?.logged !== undefined && this.t?.model && this.chosen.logged !== this.t.model
      && !this.t.model.startsWith(this.chosen.model)) this.chosen = null;
    if (this.chosen && this.t?.effort && this.t.effort !== this.chosen.loggedEffort) this.chosen = { ...this.chosen, effort: null };
    const logged = this.t?.model ? cat?.models.find((m) => this.t.model.startsWith(m.id))?.id ?? this.t.model : null;
    return {
      kind, cat,
      model: this.chosen?.model ?? logged ?? cat?.model,
      effort: this.chosen?.effort ?? this.t?.effort ?? this.keptEffort() ?? cat?.effort,
      // A pick here holds until the log reports a mode of its own.
      mode: (this.mode && this.mode.logged === this.t?.mode ? this.mode.id : null) ?? this.t?.mode ?? (kind === "claude" ? "default" : null),
    };
  }

  loadCatalogCached(kind, machine) {
    return this.catalogs[`${kind}@${machine ?? ""}`] ?? null;
  }

  // ushi-naruse (R15): the pinned bar for your last message, or null while it is in view.
  /** Whether the last message's top is above the view (scrolled past it). */
  pinVisible() {
    if (!this.lastUserEntry?.text || !this.lastUserH || this.afterH == null || !this.viewH) return false;
    const z = Number(settings()?.zoom) || 1;
    const top = 2 * z + 16 * z + this.afterH + 16 * z + this.lastUserH;
    return top > this.off * z + this.viewH + 1;
  }

  pinned(side, t) {
    const e = this.lastUserEntry;
    if (!this.pinVisible()) return null;
    const line = e.text.replace(/\s+/g, " ").trim();
    return h_flex().id("pinned-user").absolute().top(0).left(0).right(0).px(side).py(6).bg(t.background)
      .border_b(1).border_color(t.border)
      .child(div().id("pinned-user-msg").max_w_full().min_w(0).px(12).py(6).rounded(10).bg(t.raised)
        .text_size(tsz(12.5)).text_color(t.foreground).truncate().cursor_pointer()
        .tooltip("Your last message: click to show it")
        .on_click((_e, cx) => { if (this.lastUserRow != null) this.chatScroll.scroll_to_item(this.lastUserRow); this.stick = false; cx.notify(); })
        .on_mouse_down("right", (ev, cx) => this.openMenu(ev, { kind: "user", text: e.text }, cx))
        .child(line));
  }

  // ushi-naruse: the right-click menu (R14). The row says what was clicked; the root,
  // which hears the same press, says where (its own coordinates).
  openMenu(ev, target, cx) {
    // fresh: opened by this click, so the chat's own menu (below) doesn't replace it;
    // the root's handler, last, clears it.
    this.ctx = { target, at: this.ctxAt ?? ev.local_position ?? { x: 40, y: 40 }, fresh: true };
    cx.notify();
  }

  menuAction(id, cx) {
    const target = this.ctx?.target;
    this.ctx = null;
    const copy = (text) => cx.spawn(async (cx) => {
      if (!text) return;
      if (!(await copyText(text))) return notify({ title: "No clipboard tool", body: "Install wl-clipboard or xclip to copy", level: "warning", timeout: 4000 });
      notify({ title: "Copied", timeout: 1200 });
    });
    const commands = () => (target.kind === "tool" ? [target.item] : target.items ?? []).map((i) => commandOf(i.input)).filter(Boolean).join("\n");
    if (id === "copy-selection") copy(this.selection);
    else if (id === "copy") copy(target.text);
    else if (id === "copy-plain") copy(plainText(target.text));
    else if (id === "copy-command") copy(commands());
    else if (id === "copy-output") copy(target.item?.result ?? "");
    else if (id === "edit") { this.input.set_value(""); this.input.replace(target.text); this.input.focus(); }
    else if (id === "quote") { const v = this.input.value(); this.input.set_value(""); this.input.replace(quote(target.text) + v); this.input.focus(); }
    else if (id === "ask-side") { this.openSide(null, cx); this.sideInput.set_value(""); this.sideInput.replace(`About this part of the reply:\n${quote(target.text.slice(0, 600))}`); }
    else if (id === "show-terminal") this.showTerminal(cx);
    else if (id === "stop-task") for (const i of target.kind === "tool" ? [target.item] : target.items ?? []) this.stopTask(i, cx);
    else if (id === "export-md") this.exportChat("md", cx);
    else if (id === "export-pdf") this.exportChat("pdf", cx);
    cx.notify();
  }

  // ushi-naruse (spec 026): the whole chat as Markdown (its pictures and diagrams in a
  // files/ folder beside it) or as one PDF (pictures inlined, printed by the headless
  // browser), built in the cache and opened in a viewer tab at once; a bar in the chat
  // then offers to keep it (keepDialog), copied where people say. Nothing asks the
  // machine's own screen: people may be using this window from elsewhere.
  exportChat(format, cx) {
    if (!this.t || this.exporting) return;
    // The last export, not kept, goes with its tab: one temporary export at a time.
    if (this.lastExport) this.discardExport(cx);
    this.exporting = format;
    notify({ title: `Exporting the chat as ${format === "pdf" ? "PDF" : "Markdown"}…`, timeout: 2500 });
    cx.notify();
    cx.spawn(async (cx) => {
      const root = `${appHome()}/${CACHE}/exports`, stamp = Date.now(), dir = `${root}/${stamp}`, page = `${dir}/print.html`;
      try {
        await pruneExports(root);
        const entries = [...this.t.entries], at = new Date(), title = this.t.title ?? "";
        const base = exportSlug(title), kind = this.current().kind;
        const out = format === "md" ? `${dir}/${base}` : dir;
        await fs.mkdir(format === "md" ? `${out}/files` : out, { recursive: true });
        // Every picture and diagram, cached or drawn now if the chat hasn't shown it yet.
        const pictures = new Map(), diagrams = new Map();
        for (const e of entries) for (const img of [...(e.images ?? []), ...(e.items ?? []).flatMap((i) => i.images ?? [])]) {
          const c = await this.cachePicture(img);
          if (c?.abs) pictures.set(img.ref, { abs: c.abs, data: img.data ?? null });
        }
        // Diagrams as pictures for the PDF; Markdown keeps them as code (its viewers draw it).
        if (format === "pdf") for (const e of entries) if (e.kind === "assistant" || e.kind === "thinking") for (const source of mermaidSources(e.text)) {
          if (diagrams.has(source)) continue;
          let d = await this.diagramFile(source);
          for (let n = 0; !d && n < 100; n++) { await cx.sleep(300); d = await this.diagramFile(source); }
          if (d?.abs) diagrams.set(source, { abs: d.abs, data: null });
        }
        const o = { title, kind, at, partial: Boolean(this.truncated), card: (e) => this.cardFigures(e) };
        // The text is made EXPORT_CHUNK entries at a time, with a pause between: the app
        // stops a script that runs too long at once (a long chat did, 2026-11-29).
        // `state`: a turn's heading carried from one part to the next.
        const parts = async (make) => {
          const all = [], state = {};
          for (let i = 0; i < entries.length; i += EXPORT_CHUNK) { all.push(...make(entries.slice(i, i + EXPORT_CHUNK), state)); await cx.sleep(1); }
          return all;
        };
        let file, problems;
        if (format === "md") {
          const copied = new Set();
          for (const { abs } of pictures.values()) if (await copyPath(abs, `${out}/files/${baseName(abs)}`)) copied.add(baseName(abs));
          const href = (p) => (p ? `files/${baseName(p.abs)}` : null);
          const mo = { ...o, picture: (img) => href(pictures.get(img.ref)), diagram: () => null };
          file = `${out}/${base}.md`;
          const md = [markdownHead(mo), ...(await parts((es, state) => markdownBody(es, mo, state)))].join("\n\n") + "\n";
          await fs.writeFile(file, md);
          await cx.sleep(1);
          problems = proofread(md, { files: copied });
        } else {
          const inline = new Map();
          for (const p of [...pictures.values(), ...diagrams.values()]) {
            const data = p.data ?? (await readBase64(p.abs).catch(() => null));
            if (data) inline.set(p, `data:${MIME[p.abs.split(".").pop().toLowerCase()] ?? "image/png"};base64,${data}`);
          }
          const src = (p) => (p ? inline.get(p) ?? null : null);
          const ho = { ...o, picture: (img) => src(pictures.get(img.ref)), diagram: (s) => src(diagrams.get(s)) };
          const html = htmlPage(ho, await parts((es, state) => htmlRows(es, ho, state)));
          await fs.writeFile(page, html);
          await cx.sleep(1);
          problems = proofread(html, { html: true });
          file = `${out}/${base}.pdf`;
          const [program, args] = WINDOWS ? powershell(PRINT_WINDOWS, win(page), win(file)) : ["sh", ["-c", PRINT_SH, "print", page, file]];
          const r = await exec(program, args, { timeout: 180000 });
          await fs.unlink(page).catch(() => {});
          if (r.code !== 0) throw new Error(/__no_browser__/.test(r.stderr) ? "No browser to print with: install Chrome or Chromium (Edge on Windows)" : r.stderr.trim().split("\n").pop() || "The PDF wasn't made");
        }
        openInViewer(cx, { path: file });
        // What Keep copies: the Markdown's folder, or the PDF.
        this.lastExport = { format, src: format === "md" ? out : file, file, dir, name: exportFolderName(title, at), problems };
        if (problems.length) console.log(`ushi-naruse: export proofread: ${problems.map((p) => `line ${p.line}: ${p.problem}`).join("; ")}`);
      } catch (err) {
        notify({ title: "Export failed", body: String(err?.message ?? err), level: "warning", timeout: 8000 });
        await removeFolder(dir);
      } finally {
        this.exporting = null;
        cx.notify();
      }
    });
  }

  // The bar under the conversation after an export: keep it, or let it go.
  exportBar(t) {
    const x = this.lastExport;
    const button = (id, label, action, primary) => div().id(id).flex_none().px(10).py(3).rounded(6).cursor_pointer()
      .border_1().border_color(primary ? t.accent : t.border).text_size(tsz(12)).text_color(primary ? t.accent : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
    return h_flex().flex_none().mx(12).mb(6).px(12).py(6).gap(8).items_center().rounded(8).bg(t.surface).border_1().border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(tsz(12)).text_color(t.muted)
        .child(`${x.format === "pdf" ? "PDF" : "Markdown"} export open in a viewer tab. It's temporary until you keep it.`))
      // What the proofread found (spec 026): a click lists them.
      .when(x.problems?.length > 0, (el) => el.child(div().id("export-problems").flex_none().cursor_pointer().text_size(tsz(12)).text_color(t.blocked)
        .hover((s) => s.underline())
        .on_click(() => notify({ title: `Proofread: ${x.problems.length} problem${x.problems.length > 1 ? "s" : ""}`, level: "warning", timeout: 10000,
          body: x.problems.slice(0, 6).map((p) => `line ${p.line}: ${p.problem}`).join("\n") + (x.problems.length > 6 ? `\n… ${x.problems.length - 6} more` : "") }))
        .child(`${x.problems.length} problem${x.problems.length > 1 ? "s" : ""}`)))
      .child(button("export-keep", "Keep…", (_e, cx) => this.openKeep(cx), true))
      .child(button("export-discard", "Discard", (_e, cx) => this.discardExport(cx)));
  }

  // Discard: the export's viewer tabs close and its temporary folder goes.
  discardExport(cx) {
    const x = this.lastExport;
    if (!x) return;
    this.lastExport = null;
    this.keeping = false;
    const key = viewerKey({ path: x.file });
    const open = shared("viewer.open") ?? {};
    for (const [slot, id] of Object.entries(open)) {
      if (!slot.endsWith(`::${key}`)) continue;
      if (spaces().some((sp) => sp.tabs.some((t) => t.id === id))) run("tab.close", { id, confirmed: true });
      delete open[slot];
    }
    setShared("viewer.open", open);
    cx.spawn(async (cx) => { await removeFolder(x.dir); cx.notify(); });
    cx.notify();
  }

  openKeep(cx) {
    let last = null;
    try { last = localStorage.getItem("exportFolder"); } catch {}
    this.keepFolder ??= InputState.new({ placeholder: "Folder, e.g. ~/docs" });
    this.keepName ??= InputState.new({ placeholder: "Name" });
    this.keepFolder.set_value(last || "~/docs");
    this.keepName.set_value(this.lastExport.name);
    this.keeping = true;
    this.keepName.focus();
    cx.notify();
  }

  // Copies the export where people said: <folder>/<name>.pdf, or the Markdown's folder
  // as <folder>/<name>/. The folder is made if missing and remembered for next time.
  keep(cx) {
    const x = this.lastExport;
    if (!x || this.keepBusy) return;
    const typed = this.keepFolder.value().trim() || "~";
    const folder = expandHome(typed, home());
    const ext = x.format === "pdf" ? ".pdf" : "";
    const name = cleanName(this.keepName.value(), x.name, ext);
    this.keepBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const [program, args] = WINDOWS ? powershell(PLACE_WINDOWS, win(x.src), win(folder), name, ext) : ["sh", ["-c", PLACE_SH, "place", x.src, folder, name, ext]];
        const r = await exec(program, args, { timeout: 60000 });
        if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "Couldn't copy it there");
        try { localStorage.setItem("exportFolder", typed); } catch {}
        notify({ title: "Export kept", body: r.stdout.trim().split("\n").pop(), timeout: 6000 });
        this.keeping = false;
        this.lastExport = null;
      } catch (err) {
        notify({ title: "Couldn't keep the export", body: String(err?.message ?? err), level: "warning", timeout: 8000 });
      } finally {
        this.keepBusy = false;
        cx.notify();
      }
    });
  }

  keepDialog(t) {
    const close = (cx) => { this.keeping = false; cx.notify(); };
    const field = (label, state) => v_flex().gap(4)
      .child(div().text_size(tsz(11.5)).text_color(t.dim).child(label))
      .child(Input.new(state).w_full().h(30).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(tsz(12.5)));
    const button = (id, label, action, primary) => div().id(id).flex_none().px(12).py(5).rounded(6).cursor_pointer()
      .border_1().border_color(primary ? t.accent : t.border).text_size(tsz(12.5)).text_color(primary ? t.accent : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
    const pdf = this.lastExport?.format === "pdf";
    return div().id("keep-backdrop").absolute().top(0).left(0).right(0).bottom(0).bg("#00000088")
      .flex().flex_col().items_center().justify_center().p(32)
      .on_mouse_down("left", (_e, cx) => close(cx))
      .child(v_flex().id("keep-dialog").w_full().max_w(520).p(16).gap(12).rounded(12)
        .border_1().border_color(t.border).bg(t.popover).text_color(t.foreground).text_size(tsz(13)).shadow_lg()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(div().font_semibold().child(pdf ? "Keep the PDF" : "Keep the Markdown export"))
        .child(field("Folder on the computer running this window (made if missing)", this.keepFolder))
        .child(field(pdf ? "Name (.pdf is added)" : "Name (a folder with the .md and its pictures)", this.keepName))
        .child(h_flex().gap(8).justify_end()
          .child(button("keep-cancel", "Cancel", (_e, cx) => close(cx)))
          .child(button("keep-save", this.keepBusy ? "Saving…" : "Save", (_e, cx) => this.keep(cx), true))));
  }

  // A usage card's figures as the chat draws them, for an export (spec 026); the
  // context and status cards are read from the entry itself.
  cardFigures(e) {
    if (e.card !== "usage") return null;
    const k = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n ?? 0);
    const rows = Object.entries(this.t?.tokens ?? {}).map(([m, x]) => [modelName(this.current().cat?.models, m) || m, `${k(x.input)} tokens in · ${k(x.output)} out`]);
    if (e.codex !== undefined) {
      const l = e.codex, when = (t) => (t ? ` · resets ${new Date(t * 1000).toLocaleDateString()}` : "");
      for (const [name, w] of [["Short window", l?.primary], ["Weekly", l?.secondary]]) {
        const pct = w?.usedPercent ?? w?.used_percent;
        if (typeof pct === "number") rows.push([name, `${Math.round(pct)}%${when(w.resetsAt ?? w.resets_at)}`]);
      }
      return { title: "Usage", subtitle: l?.planType ?? l?.plan_type ? `${l.planType ?? l.plan_type} plan` : null, head: ["", ""], rows };
    }
    const u = e.usage ?? {}, rl = u.rate_limits ?? {};
    for (const [name, v] of [["Current session", rl.five_hour], ["This week", rl.seven_day], ["This week, Opus", rl.seven_day_opus], ["This week, Sonnet", rl.seven_day_sonnet]]) {
      if (v && typeof v.utilization === "number") rows.push([name, `${Math.round(v.utilization)}%${v.resets_at ? ` · resets ${new Date(v.resets_at * (v.resets_at < 1e12 ? 1000 : 1)).toLocaleString()}` : ""}`]);
    }
    return { title: "Usage", subtitle: u.subscription_type ? `${u.subscription_type} plan` : null, head: ["", ""], rows };
  }

  renderMenu(t) {
    if (!this.ctx) return null;
    const items = menuFor(this.ctx.target, { selection: this.selection, side: !this.dialog, exports: !this.dialog && !this.exporting });
    if (!items.length) return null;
    const W = 230, rowH = tsz(28), h = items.reduce((n, it) => n + (it.sep ? 9 : rowH), 10);
    // Event positions and sizes come zoomed, while left/top/w are zoomed again when
    // drawn: divided by the app's zoom, the menu sits at the pointer (it landed 10 %
    // further down and right at zoom 1.1).
    const z = Number(settings()?.zoom) || 1;
    const size = this.rootSize ?? { width: 800 * z, height: 600 * z };
    const x = Math.max(4, Math.min(this.ctx.at.x / z, size.width / z - W - 8));
    const y = Math.max(4, Math.min(this.ctx.at.y / z, size.height / z - h - 8));
    return v_flex().id("ctx-menu").absolute().left(x).top(y).w(W).p(5).rounded(10).border_1().border_color(t.border)
      .bg(t.popover).shadow_lg().text_size(tsz(12.5))
      .on_mouse_down_out((_e, cx) => { if (this.ctx) { this.ctx = null; cx.notify(); } })
      .children(items.map((it, k) => it.sep
        ? div().mx(6).my(4).h(1).bg(t.border)
        : h_flex().id(`ctx-${k}`).h(rowH).px(8).rounded(6).items_center().cursor_pointer().text_color(t.foreground)
            .hover((s) => s.bg(t.hover))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.menuAction(it.id, cx)).child(it.label)));
  }

  // Re-sets each text box's value (chips and cursor kept) so it lays out at the new size.
  relayBoxes() {
    for (const st of [this.input, this.sideInput, this.search]) {
      if (!st) continue;
      try {
        const range = st.selected_range();
        st.set_value(st.content());
        st.set_selected_range(range);
      } catch { /* a box mid-edit: it lays out on its next change */ }
    }
  }

  // ushi-naruse: the chat's text size, one px a step; 0 goes back to the terminals'.
  setFont(step) {
    if (!step) return setShared(FONT_KEY, null);
    const next = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(chatFont()) + step));
    setShared(FONT_KEY, next === Math.round(termFont()) ? null : next);
  }

  // ushi-naruse: the escape hatch. The agent's terminal takes the chat's place in its
  // tab and the chat closes; the session keeps running. herdr-mods' labels come off
  // first, so its clean-up neither ends the agent (hm.chat) nor shows it twice (chat.tab).
  backToTerminal(cx) {
    if (this.moving) return;
    const own = this.ownPane() ?? panes().find((p) => p.mod === "ushi-naruse" && p.focused);
    if (!own || this.terminal()?.state !== "live") { this.error = "Can't find this chat's pane or its agent"; return cx.notify(); }
    this.moving = true;
    const here = () => panes().some((p) => p.terminal === this.term && p.tab === own.tab);
    cx.spawn(async (cx) => {
      waitWith((ms) => cx.sleep(ms));
      try {
        await hc(["label", this.term, "hm.chat=", "chat.tab=", "ushi.chat="]);
        if (!here()) {
          const space = spaces().find((s) => s.tabs?.some((x) => x.id === own.tab))?.id;
          if (!space) throw new Error("the chat's space is gone");
          await adopt(this.term, space, own.tab);
          for (let i = 0; i < 100 && !here(); i++) await cx.sleep(100);
          // Never close the chat before the terminal has a pane here: the chat may be the
          // tab's last pane, and closing that tab would end the session (#12, njv-cachyos).
          if (!here()) throw new Error(`its terminal (${this.term}) has no pane in this tab yet; the chat stays open so the session is kept. Try again, or Show terminal`);
        }
        if (own.zoomed) await herdr("pane.zoom", { pane: own.pane }).catch(() => {});
        run("pane.close", { pane: own.pane });
      } catch (e) {
        this.error = `Couldn't bring the terminal back: ${e?.message ?? e}`;
        this.moving = false;
        cx.notify();
      }
    });
  }

  // herdr-mods (spec 023): on a window of the app fork with native nested tabs, this
  // chat and its agent's terminal are members of one stack: the agent's member
  // (panes() entry) when so, else null. Hiding and showing then switch members.
  nativeAgent(mine) {
    const me = mine && panes().find((p) => p.pane === mine.pane);
    const agent = panes().find((p) => p.terminal === this.term);
    return me?.stack && agent?.stack && agent.stack.id === me.stack.id ? agent : null;
  }

  // Shows the agent's terminal to the right of the chat, or hides it again.
  toggleTerminal(cx) {
    const mine = this.myPane();
    const agent = this.nativeAgent(mine);
    if (agent) return run("pane.show", { pane: agent.stack.shown ? mine.pane : agent.pane });
    if (mine && !this.termHidden(mine)) return this.hideTerminal(mine, cx);
    this.showTerminal(cx);
  }

  // Hiding moves only the agent's terminal away (see backstage.js): other
  // terminals split beside the chat stay.
  hideTerminal(mine, cx) {
    // herdr-mods (spec 023): a native stack shows the chat instead.
    if (this.nativeAgent(mine)) return run("pane.show", { pane: mine.pane });
    if (this.moving) return;
    this.moving = true;
    cx.spawn(async (cx) => {
      waitWith((ms) => cx.sleep(ms));
      try { await hide(this.terminal(), mine.tab); } catch (e) { this.error = `Couldn't hide the terminal: ${e?.message ?? e}`; }
      this.moving = false;
      cx.notify();
    });
  }

  showTerminal(cx) {
    const mine = this.myPane();
    // herdr-mods (spec 023): a native stack shows the agent's member.
    const agent = this.nativeAgent(mine);
    if (agent) return run("pane.show", { pane: agent.pane });
    if (!mine) {
      if (this.terminal()?.state === "live") run("terminal.peek", { terminal: this.term });
      return;
    }
    if (!this.termHidden(mine)) {
      const tp = panes().find((p) => p.terminal === this.term);
      return tp && run("pane.focus", { pane: tp.pane });
    }
    // herdr-mods (spec 021 D6): the terminal is shown where it waits, in its own tab with
    // its nested tabs, as the nested-tabs strip shows it; nothing moves.
    const waiting = away(this.terminal()) && panes().find((p) => p.terminal === this.term);
    if (waiting) {
      const at = Date.now();
      setShared("nested-tabs.chat-side", { terminal: this.term, at });
      setShared("nested-tabs.request", { pane: waiting.pane, terminal: this.term, at });
      run("tab.select", { id: waiting.tab });
      run("pane.focus", { pane: waiting.pane });
      return;
    }
    if (this.moving) return;
    this.moving = true;
    // One after another through the CLI: a swap sent before the zoom lands
    // does nothing. The swap is a no-op when the terminal is already right.
    cx.spawn(async (cx) => {
      waitWith((ms) => cx.sleep(ms));
      try {
        if (mine.zoomed) await herdr("pane.zoom", { pane: mine.pane });
        if (away(this.terminal())) await show(this.terminal());
        let tp = null;
        for (let i = 0; i < 30 && !tp; i++) {
          tp = panes().find((p) => p.terminal === this.term && p.tab === mine.tab);
          if (!tp) await cx.sleep(100);
        }
        if (tp) {
          await herdr("pane.focus", { pane: tp.pane });
          await herdr("pane.swap", { direction: "right" }).catch(() => {});
        }
      } catch (e) { this.error = `Couldn't show the terminal: ${e?.message ?? e}`; }
      this.moving = false;
      cx.notify();
    });
  }

  // Dropped files are copied first: a screenshot dragged from its corner
  // thumbnail is a temporary file macOS deletes moments later.
  addFiles(paths, cx) {
    this.input.focus();
    cx.spawn(async (cx) => {
      for (const src of paths) {
        const name = baseName(src);
        const path = `${appHome()}/${CACHE}/files/${Date.now()}-${name}`;
        await fs.mkdir(`${appHome()}/${CACHE}/files`, { recursive: true }).catch(() => {});
        if (!(await copyPath(src, path))) { this.error = `Couldn't attach ${name}`; continue; }
        const a = { path, name, image: IMAGE_EXT.test(name) ? { path } : null };
        if (a.image) this.cache(a.image, cx);
        this.attach.push(a);
      }
      cx.notify();
    });
  }

  // A pasted screenshot: save the clipboard image and attach it.
  pasteImage(cx) {
    cx.spawn(async (cx) => {
      const path = `${appHome()}/${CACHE}/paste-${Date.now()}.png`;
      const got = await pasteImage(path);
      if (got === "missing") notify({ title: "Can't paste images here", body: "Install wl-clipboard (or xclip), or drop the image on the chat", level: "warning", timeout: 5000 });
      else if (got) this.addFiles([path], cx);
    });
  }

  /** Scrolls to the newest row on the next draw. */
  toBottom() {
    this.off = 0;
    this.stick = true;
  }

  /** Reads the native scroll position into `off` (distance from the bottom, unzoomed); returns what the overlays depend on. */
  readScroll() {
    const z = Number(settings()?.zoom) || 1;
    const o = this.chatScroll.offset(), c = this.chatScroll.content_size(), v = this.chatScroll.viewport_size();
    this.off = Math.max(0, (c.height - o.y - v.height) / z);
    return `${this.off > 1}/${this.off > 40}/${this.pinVisible()}`;
  }

  /** Whether the wheel turned within the last `ms`. */
  scrolledWithin(ms) {
    return Date.now() - (this.wheelAt ?? 0) < ms;
  }

  /** At the newest row by the scroll position now, and not being scrolled. */
  atBottom() {
    this.scrollState = this.readScroll();
    return this.off <= 1 && !this.scrolledWithin(300);
  }

  /** Whether this chat's tab is the one shown in its space (a chat with no pane, an overlay, counts as shown). */
  isShown() {
    if (appWindow()?.visible === false) return false;
    const mine = this.myPane();
    if (!mine) return true;
    const local = (id) => String(id ?? "").slice(String(id ?? "").lastIndexOf("/") + 1);
    const tab = local(mine.tab);
    return spaces().some((s) => s.active && (s.tabs ?? []).some((x) => x.active && local(x.id) === tab));
  }

  /** Redraws when shown; a hidden chat redraws once it is shown again (the 1 s focus timer). */
  notifyShown(cx) {
    if (this.isShown()) { this.staleHidden = false; cx.notify(); }
    else this.staleHidden = true;
  }

  /** After a wheel turn, redraws only when the "↓ Latest" button or the pinned message should change. */
  scrolled(cx) {
    if (this.scrollCheck) return;
    this.scrollCheck = true;
    cx.timer.after(60, (cx) => {
      this.scrollCheck = false;
      const was = this.scrollState;
      this.scrollState = this.readScroll();
      if (this.scrollState !== was) cx.notify();
    });
  }

  // ---- drawing ----

  chip(id, label, selected, action, t) {
    return div().id(id).px(10).py(5).rounded(8).cursor_pointer().text_size(tsz(12)).border_1()
      .border_color(selected ? t.accent : t.border).bg(selected ? t.selected : t.surface)
      .text_color(selected ? t.foreground : t.muted).hover((s) => s.bg(t.hover)).on_click(action).child(label);
  }

  button(id, text, action, t, primary) {
    return div().id(id).flex_none().px(10).py(5).rounded(8).cursor_pointer().text_size(tsz(12))
      .relative().bg(primary ? "#00000000" : t.raised).text_color(primary ? ON_GRADIENT : t.foreground).when(Boolean(primary), (el) => el.child(gradFill(8))) // ANIM-REDRAW:
      .hover((s) => s.opacity(0.85)).on_click(action).child(text);
  }

  /** A reply's picture on a line of its own, drawn as wide as the column allows. */
  articleImage({ path, alt }, id, t) {
    const c = this.images[hash(path)];
    if (!c || typeof c === "string") return div().w_full().text_size(tsz(12)).text_color(t.dim).child(c === "failed" ? `(${alt || path})` : "…");
    const { w, h } = articleSize(c, (this.rootSize?.width ?? 800) - 80);
    return v_flex().w_full().gap(4).py(4)
      .child(div().id(`art-${id}`).cursor_pointer().rounded(8).overflow_hidden().border_1().border_color(t.border)
        .tooltip("Open (zoom)").on_click((_e, cx) => this.showImage(c, cx)).child(image(c.rel).w(w).h(h)))
      .when(Boolean(alt), (el) => el.child(div().text_size(tsz(11.5)).text_color(t.dim).child(alt)));
  }

  img(ref, t, maxW = 360, maxH = 260) {
    const c = this.images[ref];
    if (!c || typeof c === "string") {
      return div().w(120).h(80).rounded(8).bg(t.raised).flex().items_center().justify_center()
        .text_size(tsz(11)).text_color(t.dim).child(c === "failed" ? "image" : "…");
    }
    const k = Math.min(1, maxW / c.w, maxH / c.h);
    return div().id(`img-${ref}`).cursor_pointer().rounded(8).overflow_hidden().border_1().border_color(t.border)
      .tooltip("Open").on_click((_e, cx) => this.showImage(c, cx))
      .child(image(c.rel).w(Math.round(c.w * k)).h(Math.round(c.h * k)));
  }

  /** A local picture opens in the image viewer, anything else as before. */
  openLink(url, cx) {
    if (!isLocalImage(url)) return openFile(url);
    cx.spawn(async (cx) => {
      const pic = await this.cachePicture({ path: localPath(url) });
      if (pic?.rel) this.showImage(pic, cx); else openFile(url);
    });
  }

  /** Shows a cached picture over the chat, or hides it with `null`. */
  showImage(pic, cx) {
    const r = this.rootSize;
    this.viewing = pic ? new ImageViewer(pic, r ? { width: r.width - 48, height: r.height - 90 } : null, cx.focus_handle()) : null;
    if (this.viewing) this.viewing.focus.focus(); else this.input.focus();
    cx.notify();
  }

  markdown(id, text) {
    // ushi-naruse: the last selection, for the right-click menu's Copy selection.
    // ushi-naruse: line breaks kept, as the terminal shows them (R1i).
    // ushi-naruse: a selection is copied when it settles (the pointer released, a double
    // or triple click), as the herdr TUI does; the right-click menu's Copy stays.
    // Bare URLs are made links (linkBareUrls), which a click opens, shift-click too.
    return TextView.markdown(id, keepLineBreaks(linkBareUrls(text))).selectable(true).on_link_click((url, cx) => this.openLink(url, cx)).on_selection_change((sel, cx) => this.selected(sel, cx));
  }

  // ushi-naruse: text shown exactly as written (tool output), selectable like the rest.
  literal(id, text) {
    return TextView.markdown(id, literalMarkdown(text)).selectable(true).raw_html(false).on_link_click((url, cx) => this.openLink(url, cx)).on_selection_change((sel, cx) => this.selected(sel, cx));
  }

  // A settled selection: kept for the right-click menu's Copy, and copied now, which a
  // "Copied" pill over the bottom of the chat says for a moment (copiedPill).
  selected(sel, cx) {
    this.selection = sel?.text ? plainSpaces(sel.text) : null;
    if (!this.selection) return;
    cx.write_to_clipboard(this.selection);
    const copied = this.copied = { n: [...this.selection].length, at: Date.now() };
    cx.timer.after(1400, (cx) => { if (this.copied === copied) { this.copied = null; cx.notify(); } });
    cx.notify();
  }

  copiedPill(t) {
    const n = this.copied?.n ?? 0;
    return div().absolute().bottom(10).left(0).right(0).flex().justify_center()
      .child(div().px(12).py(4).rounded_full().bg(t.popover).border_1().border_color(t.border).shadow_md()
        .text_size(tsz(12)).text_color(t.foreground).child(n > 1 ? `Copied · ${n} characters` : "Copied"));
  }

  // A row whose height is kept (spec 009: scrolling to a row).
  measured(e, el) {
    return div().id(`h-${e.key}`).flex_none().w_full().on_size_change((size) => { this.heights[e.key] = size.height; }).child(el);
  }

  entry(e, t, last) {
    if (e.kind === "user") {
      // A width of its own: with only a max width, the text inside shrinks to
      // one letter per line when the pane narrows. Sized from the longest line.
      const side = Math.max(18, Math.round((this.width - COLUMN) / 2) + 16);
      const max = Math.max(120, Math.floor((this.width - 2 * side) * 0.85));
      const longest = Math.max(0, ...(e.text ?? "").split("\n").map((l) => l.length));
      const w = e.images.length ? max : Math.min(max, Math.ceil(longest * 7.6 * SCALE) + 32);
      const bubble = userBubble(14, t); // ANIM-REDRAW:
      // ushi-naruse: on the left, like the agent's replies (and Claude Code's terminal).
      // Copy and Edit are in its right-click menu (R14): no row kept for hover buttons.
      return v_flex().id(`row-${e.key}`).w_full().items_start().pb(10)
        .on_mouse_down("right", (ev, cx) => this.openMenu(ev, { kind: "user", text: e.text }, cx))
        .child(v_flex().w(w).flex_none().gap(8).px(14).py(10).rounded(14).relative().bg(bubble.bg).when(Boolean(bubble.under), (el) => el.child(bubble.under)) // ANIM-REDRAW:
          .when(Boolean(e.from), (el) => el.child(div().text_size(tsz(11)).text_color(t.dim).child(`from ${e.from}`)))
          .when(e.images.length > 0, (el) => el.child(h_flex().flex_wrap().gap(6).children(e.images.map((i) => this.img(i.ref, t, 280, 200)))))
          .when(Boolean(e.text), (el) => el.child(this.markdown(e.key, emojify(e.text))))
          .when(Boolean(bubble.over), (el) => el.child(bubble.over))); // ANIM-REDRAW:
    }
    if (e.kind === "assistant") {
      // ushi-naruse: Copy and the rest are in its right-click menu (R14).
      return v_flex().id(`row-${e.key}`).w_full().pb(10)
        .on_mouse_down("right", (ev, cx) => this.openMenu(ev, { kind: "assistant", text: e.text }, cx))
        .child(this.reply(e, t));
    }
    // ushi-naruse: Claude's thinking that the terminal shows as a reply: dimmed.
    if (e.kind === "thinking") {
      return v_flex().id(`row-${e.key}`).w_full().pb(6).pl(10).border_l_2().border_color(t.border).text_color(t.muted)
        .on_mouse_down("right", (ev, cx) => this.openMenu(ev, { kind: "assistant", text: e.text }, cx))
        .child(div().text_size(tsz(11)).text_color(t.dim).pb(2).child("Thinking"))
        .child(this.reply(e, t));
    }
    if (e.kind === "card") return this.card(e, t);
    // What a slash command printed, as the terminal shows it.
    if (e.kind === "output") {
      const lines = e.text.split("\n");
      const shown = lines.length > 40 ? [...lines.slice(0, 40), `… ${lines.length - 40} more lines`] : lines;
      const mono = settings().font_family;
      return div().w_full().px(14).py(10).rounded(10).bg(t.surface).text_size(tsz(11.5)).text_color(t.muted)
        .when(Boolean(mono), (d) => d.font_family(mono))
        .child(this.markdown(`out-${e.key}`, "~~~~text\n" + shown.join("\n") + "\n~~~~"));
    }
    if (e.kind === "note") {
      const text = e.text.length > 400 ? e.text.slice(0, 400) + "…" : e.text;
      const note = h_flex().w_full().justify_center().child(
        h_flex().gap(8).px(10).py(3).rounded(8).bg(t.surface).text_size(tsz(11.5)).text_color(t.dim).child(text)
          .when(Boolean(e.summary), (el) => el.child(div().id(`sum-${e.key}`).cursor_pointer().text_color(t.accent)
            .hover((s) => s.underline())
            .on_click((_e, cx) => { this.summaryOpen = this.summaryOpen === e.key ? null : e.key; cx.notify(); })
            .child(this.summaryOpen === e.key ? "Hide summary" : "Show summary"))));
      if (!e.summary || this.summaryOpen !== e.key) return note;
      return v_flex().w_full().gap(8).child(note).child(div().w_full().px(16).py(12).rounded(12).border_1()
        .border_color(t.border).bg(t.surface).text_size(tsz(13)).child(this.markdown(`summary-${e.key}`, e.summary)));
    }
    return this.tools(e, t, last);
  }

  // The context, status and usage cards, as the Claude app draws them.
  card(e, t) {
    const box = (title, sub) => v_flex().w_full().max_w(620).p(14).gap(10).rounded(12).border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().gap(8).items_baseline().child(div().text_size(tsz(13)).font_semibold().child(title))
        .when(Boolean(sub), (el) => el.child(div().text_size(tsz(12)).text_color(t.dim).child(sub))));
    const bar = (pct, color) => div().w_full().h(6).rounded(3).bg(t.raised)
      .child(div().h_full().rounded(3).bg(color).w(`${Math.max(0, Math.min(100, pct))}%`));
    const row = (k, v) => h_flex().gap(12).text_size(tsz(12.5)).child(div().w(110).flex_none().text_color(t.muted).child(k)).child(div().flex_1().min_w(0).child(String(v)));
    if (e.loading) return box(e.title ?? (e.card === "usage" ? "Usage" : e.card === "status" ? "Status" : "Context"))
      .child(h_flex().gap(8).text_size(tsz(12)).text_color(t.muted).child(div().text_color(t.working).frames(SPINNER, 90)).child("Asking Claude…"));
    if (e.error) return box(e.title ?? "Usage").child(div().text_size(tsz(12)).text_color(t.blocked).child(e.error));
    if (e.card === "context") {
      const COLORS = { "System prompt": t.dim, "System tools": t.muted, "MCP tools": t.ansi2, "MCP server instructions": t.ansi2, "Memory files": t.ansi3,
        "Skills": t.ansi5, "Messages": t.accent, "Custom agents": t.ansi6, "Free space": t.raised, "Autocompact buffer": t.border };
      const used = e.cats.filter((c) => !/deferred|free space|autocompact/i.test(c.name));
      const rest = e.cats.filter((c) => /free space|autocompact/i.test(c.name));
      const line = (c) => h_flex().gap(10).items_center().text_size(tsz(12.5))
        .child(div().size(9).rounded(3).flex_none().bg(COLORS[c.name] ?? t.ansi4))
        .child(div().flex_1().text_color(/free|autocompact/i.test(c.name) ? t.muted : t.foreground).child(c.name))
        .child(div().w(60).flex_none().text_color(t.muted).child(c.tokens))
        .child(div().w(48).flex_none().text_color(t.dim).child(`${c.pct}%`));
      return box("Context", e.model)
        .child(h_flex().gap(8).items_baseline().child(div().text_size(tsz(20)).font_semibold().child(`${e.pct ?? 0}%`))
          .child(div().text_size(tsz(12)).text_color(t.muted).child(`${e.used ?? "?"} of ${e.max ?? "?"} tokens used`)))
        .child(h_flex().w_full().h(8).rounded(4).overflow_hidden().bg(t.raised)
          .children(used.filter((c) => c.pct > 0).map((c) => div().h_full().bg(COLORS[c.name] ?? t.ansi4).w(`${Math.max(0.6, c.pct)}%`))))
        .child(v_flex().gap(5).children([...used, ...rest].map(line)));
    }
    if (e.card === "info") return this.infoView(e, box, t);
    if (e.card === "status") return box("Status").child(v_flex().gap(6).children(e.rows.map(([k, v]) => row(k, v))));
    if (e.codex !== undefined) return this.codexUsage(e.codex, box, bar, row, t);
    const u = e.usage, rl = u.rate_limits ?? {};
    const money = (m) => m ? `${m.currency === "USD" ? "$" : ""}${(m.amount_minor / 10 ** (m.exponent ?? 2)).toFixed(2)}` : "";
    // The terminal keeps the session's cost to itself; its log has the tokens.
    const models = Object.entries(this.t?.tokens ?? {});
    const k = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n ?? 0);
    const limits = [["Current session", rl.five_hour], ["This week", rl.seven_day], ["This week, Opus", rl.seven_day_opus], ["This week, Sonnet", rl.seven_day_sonnet]]
      .filter(([, v]) => v && typeof v.utilization === "number");
    const tips = u.behaviors?.day?.recommendations ?? [];
    return box("Usage", u.subscription_type ? `${u.subscription_type} plan` : null)
      .child(v_flex().gap(6)
        .when(!models.length, (el) => el.child(row("This session", "nothing yet")))
        .children(models.map(([m, x]) => row(modelName(this.current().cat?.models, m) || m, `${k(x.input)} tokens in · ${k(x.output)} out`))))
      .children(limits.map(([name, v]) => v_flex().gap(4)
        .child(h_flex().text_size(tsz(12.5)).child(div().flex_1().child(name)).child(div().text_color(t.muted).child(`${Math.round(v.utilization)}%${v.resets_at ? ` · resets ${new Date(v.resets_at * (v.resets_at < 1e12 ? 1000 : 1)).toLocaleString()}` : ""}`)))
        .child(bar(v.utilization, v.utilization >= 90 ? t.blocked : t.accent))))
      .when(Boolean(rl.spend?.enabled), (el) => el.child(v_flex().gap(4)
        .child(h_flex().text_size(tsz(12.5)).child(div().flex_1().child("Usage credits")).child(div().text_color(t.muted).child(`${money(rl.spend.used)} of ${money(rl.spend.limit)} · ${rl.spend.percent}%`)))
        .child(bar(rl.spend.percent, rl.spend.severity === "normal" ? t.accent : t.blocked))))
      .when(tips.length > 0, (el) => el.child(v_flex().gap(4).pt(2)
        .child(div().text_size(tsz(11.5)).font_semibold().text_color(t.dim).child("Today's tips"))
        .children(tips.map((r) => div().text_size(tsz(12)).text_color(t.muted).child(`${r.title}${r.detail ? ` — ${r.detail}` : ""}`)))));
  }

  infoView(e, box, t) {
    const small = (id, label, action) => div().id(id).flex_none().px(8).py(3).rounded(6).cursor_pointer().bg(t.raised).text_size(tsz(11.5))
      .hover((s) => s.bg(t.hover)).on_click(action).child(label);
    const STATUS = { connected: t.done, on: t.done, failed: t.blocked, "needs login": t.blocked, disabled: t.dim, off: t.dim, pending: t.working };
    return box(e.title)
      .when(Boolean(e.note), (el) => el.child(div().text_size(tsz(12)).text_color(t.muted).child(e.note)))
      .children(e.sections.filter((x) => x.rows.length).map((sec, si) => v_flex().gap(2)
        .when(Boolean(sec.title), (el) => el.child(div().pt(4).text_size(tsz(11)).font_semibold().text_color(t.dim).child(sec.title)))
        .children(sec.rows.slice(0, 80).map((r, ri) => h_flex().id(`info-${e.key}-${si}-${ri}`).px(8).py(6).gap(10).items_center().rounded(8)
          .when(Boolean(r.run), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(r.run))
          .child(v_flex().flex_1().min_w(0)
            .child(div().text_size(tsz(12.5)).font_medium().truncate().child(r.label))
            .when(Boolean(r.detail), (el) => el.child(div().text_size(tsz(11.5)).text_color(t.muted).truncate().child(r.detail))))
          .when(Boolean(r.status), (el) => el.child(h_flex().flex_none().gap(5).items_center().text_size(tsz(11.5)).text_color(t.muted)
            .child(div().size(7).rounded_full().bg(STATUS[r.status] ?? t.dim)).child(r.status)))
          .children((r.actions ?? []).map(([label, run], ai) => small(`ia-${e.key}-${si}-${ri}-${ai}`, label, run)))))))
      .when(e.buttons.length > 0, (el) => el.child(h_flex().gap(6).flex_wrap().pt(2)
        .children(e.buttons.map(([label, run], i) => this.button(`ib-${e.key}-${i}`, label, run, t)))));
  }

  // Codex's usage: its spend limit and rate-limit windows, and this session's tokens.
  codexUsage(l, box, bar, row, t) {
    const k = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n ?? 0);
    const when = (s) => s ? ` · resets ${new Date(s * 1000).toLocaleDateString()}` : "";
    const ind = l?.individualLimit ?? l?.individual_limit;
    const windows = [["Short window", l?.primary], ["Weekly", l?.secondary]].filter(([, w]) => w && typeof (w.usedPercent ?? w.used_percent) === "number");
    const models = Object.entries(this.t?.tokens ?? {});
    return box("Usage", l?.planType ?? l?.plan_type ? `${l.planType ?? l.plan_type} plan` : null)
      .child(v_flex().gap(6)
        .when(!models.length, (el) => el.child(row("This session", "nothing yet")))
        .children(models.map(([m, x]) => row(modelName(this.current().cat?.models, m) || m, `${k(x.input)} tokens in · ${k(x.output)} out`))))
      .when(Boolean(ind), (el) => {
        const used = Number(ind.used), limit = Number(ind.limit), pct = limit ? Math.round(100 * used / limit) : 100 - (ind.remainingPercent ?? 0);
        return el.child(v_flex().gap(4)
          .child(h_flex().text_size(tsz(12.5)).child(div().flex_1().child("Spend limit"))
            .child(div().text_color(t.muted).child(`$${used.toFixed(2)} of $${limit.toFixed(2)} · ${pct}%${when(ind.resetsAt)}`)))
          .child(bar(pct, pct >= 90 ? t.blocked : t.accent)));
      })
      .children(windows.map(([name, w]) => {
        const pct = w.usedPercent ?? w.used_percent;
        return v_flex().gap(4)
          .child(h_flex().text_size(tsz(12.5)).child(div().flex_1().child(name)).child(div().text_color(t.muted).child(`${Math.round(pct)}%${when(w.resetsAt ?? w.resets_at)}`)))
          .child(bar(pct, pct >= 90 ? t.blocked : t.accent));
      }))
      .when(!l, (el) => el.child(div().text_size(tsz(12)).text_color(t.muted).child("Codex didn't report its limits.")));
  }

  tools(e, t, last) {
    const open = this.open.has(e.key);
    // The call the running card shows: one call alone is the card; in a group, the
    // card sits under the row (or in the call's place when the group is open).
    const at = this.running && this.runAt?.key === e.key ? this.runAt.item : null;
    if (at && e.items.length === 1) return this.runningView(t, at);
    const names = [...new Set(e.items.map((i) => i.name))];
    const one = e.items.length === 1 ? e.items[0] : null;
    const label = one ? `${one.name}${one.summary ? " · " + one.summary : ""}` : `${e.items.length} tool calls · ${names.join(", ")}`;
    // ushi-naruse (spec 009): background work runs until Claude Code reports it ended,
    // busy terminal or not.
    const background = e.items.some((i) => i.bg?.status === "running");
    const running = background || (last && e.items.some((i) => i.result === null && !i.bg && i !== at) && this.terminal()?.status === "working");
    const failed = e.items.some((i) => i.error);
    // Calls you stopped (declined at the prompt, interrupted while running): how many.
    const stopped = e.items.filter((i) => i.stopped);
    const stopWord = stopped.length ? `${one ? "" : stopped.length + " "}${[...new Set(stopped.map((i) => i.stopped))].join(", ")}` : null;
    const progress = this.progressOf(one ?? e.items.find((i) => i.bg?.status === "running") ?? {});
    const over = one?.bg && one.bg.status !== "running" ? one.bg : null;
    const thumbs = e.items.flatMap((i) => i.images);
    return v_flex().w_full().gap(6)
      .child(h_flex().id(`tg-${e.key}`).gap(6).items_center().cursor_pointer().text_size(tsz(TOOL_TEXT)).text_color(t.dim)
        .on_mouse_down("right", (ev, cx) => this.openMenu(ev, { kind: "tools", items: e.items }, cx))
        .hover((s) => s.text_color(t.muted))
        .on_click((_ev, cx) => { open ? this.open.delete(e.key) : this.open.add(e.key); cx.notify(); })
        .child(div().w(10).flex_none().child(open ? "▾" : "▸"))
        .child(div().flex_shrink_1().min_w(0).truncate().child(label))
        .when(e.items.some((i) => i.bg), (el) => el.child(div().flex_none().px(5).rounded(4).border_1().border_color(t.border).text_color(t.dim).child("background")))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(progress ?? ""))
        .when(Boolean(over) && !failed, (el) => el.child(div().flex_none().text_color(over.status === "completed" ? t.dim : t.blocked)
          .child(`${over.status === "completed" ? "done" : over.status}${over.ended && over.started ? " · " + elapsed(over.ended - over.started) : ""}`)))
        .when(running, (el) => el.child(div().flex_none().text_color(t.working).frames(SPINNER, 90)))
        .when(Boolean(stopWord), (el) => el.child(div().flex_none().px(5).rounded(4).border_1().border_color(t.border).text_color(t.muted).child(stopWord)))
        .when(failed, (el) => el.child(div().flex_none().text_color(t.blocked).child(one?.bg ? one.bg.status : "error"))))
      .when(!open && thumbs.length > 0, (el) => el.child(h_flex().pl(16).gap(6).children(thumbs.map((i) => this.img(i.ref, t, 160, 110)))))
      .when(!open && Boolean(at), (el) => el.child(this.runningView(t, at)))
      .when(open, (el) => el.children(e.items.map((i, n) => (i === at ? this.runningView(t, at) : this.tool(e.key, n, i, t)))));
  }

  tool(key, n, i, t) {
    // ushi-naruse (spec 009): a background script shows its output file's last lines.
    const out = i.bg?.kind === "shell" && !i.result ? this.outputs[i.id]?.lines?.join("\n") : null;
    const result = (out ?? i.result ?? "").split("\n");
    const progress = this.progressOf(i);
    const clipped = result.length > 30 ? [...result.slice(0, 30), `… ${result.length - 30} more lines`] : result;
    return v_flex().id(`tool-${key}-${n}`).pl(16).gap(4)
      .on_mouse_down("right", (ev, cx) => this.openMenu(ev, { kind: "tool", item: i }, cx))
      .child(h_flex().gap(6).text_size(tsz(TOOL_TEXT))
        .child(div().flex_none().font_semibold().text_color(t.muted).child(i.name))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(i.summary))
        // Which call of the group it was: stopped by you, or failed.
        .when(Boolean(i.stopped), (el) => el.child(div().flex_none().text_color(t.muted).child(i.stopped)))
        .when(i.error && !i.bg, (el) => el.child(div().flex_none().text_color(t.blocked).child("error"))))
      .when(Boolean(i.bg?.summary || progress), (el) => el.child(div().text_size(tsz(TOOL_TEXT)).text_color(i.bg?.status && !["running", "completed"].includes(i.bg.status) ? t.blocked : t.dim)
        .child(progress ?? i.bg.summary)))
      .when(i.images.length > 0, (el) => el.child(h_flex().flex_wrap().gap(6).children(i.images.map((im) => this.img(im.ref, t, 280, 200)))))
      // An edit's change as a diff (spec 025 R4), in place of Claude Code's note about it.
      .when(Boolean(i.patch), (el) => el.child(this.diffView(`diff-${key}-${n}`, i.patch.text, t)))
      .when(!i.patch && result.join("").trim() !== "", (el) => el.child(
        // ushi-naruse: monospace text, not a Markdown code block, which keeps its own (larger) size.
        v_flex().px(10).py(8).rounded(6).border_1().border_color(i.error ? t.blocked : t.border).bg(t.surface)
          .text_size(tsz(TOOL_OUTPUT)).text_color(t.muted)
          // The terminal's font (Victor Mono's descenders are deep): a line tall enough
          // for it, not the chat text's, which cut off the bottoms of p, g and _.
          .line_height(`${Math.ceil(tsz(TOOL_OUTPUT) * 1.5)}px`)
          .when(Boolean(settings().font_family), (d) => d.font_family(settings().font_family))
          // ushi-naruse: selectable, still as written (lib/chat-text.js literalMarkdown).
          .child(this.literal(`out-${key}-${n}`, clipped.join("\n")))));
  }

  // A diff's rows (lib/diff.js parseDiff): old and new line numbers, removed lines on a
  // red tint, added on a green one, each hunk's header dim; the first 30 rows, then how
  // many more (spec 025 R4).
  diffView(id, text, t) {
    const { rows, added, removed } = parseDiff(text);
    const shown = rows.filter((r) => r.kind !== "meta");
    const clipped = shown.slice(0, 30);
    const red = t.ansi1 ?? t.blocked, green = t.ansi2 ?? t.accent;
    const mono = settings().font_family;
    const lh = Math.ceil(tsz(TOOL_OUTPUT) * 1.5);
    const num = (v) => div().w(34).flex_none().text_right().text_color(t.dim).child(v == null ? "" : String(v));
    return v_flex().id(id).w_full().min_w(0).py(4).rounded(6).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
      .text_size(tsz(TOOL_OUTPUT)).line_height(`${lh}px`).text_color(t.muted)
      .when(Boolean(mono), (d) => d.font_family(mono))
      .child(h_flex().px(10).pb(2).gap(8).text_color(t.dim)
        .child(div().text_color(green).child(`+${added}`)).child(div().text_color(red).child(`−${removed}`)))
      .children(clipped.map((r) => h_flex().w_full().min_w(0).gap(6).px(4)
        .when(r.kind === "add", (el) => el.bg(green + "22").text_color(t.foreground))
        .when(r.kind === "del", (el) => el.bg(red + "22").text_color(t.foreground))
        .when(r.kind === "hunk" || r.kind === "note", (el) => el.text_color(t.dim))
        .child(num(r.old)).child(num(r.new))
        .child(div().w(10).flex_none().text_color(r.kind === "add" ? green : r.kind === "del" ? red : t.dim).child(r.kind === "add" ? "+" : r.kind === "del" ? "−" : ""))
        .child(div().flex_1().min_w(0).truncate().child(r.text || " "))))
      .when(shown.length > clipped.length, (el) => el.child(div().px(10).pt(2).text_color(t.dim).child(`… ${shown.length - clipped.length} more lines`)));
  }

  // Model and effort picks, for a new chat or the running one.
  modelChips(prefix, cat, model, effort, pick, t) {
    const efforts = cat?.models.find((m) => m.id === model)?.efforts ?? [];
    const label = (text) => div().w(52).flex_none().pt(5).text_size(tsz(12)).text_color(t.dim).child(text);
    return v_flex().gap(8)
      .child(h_flex().gap(8).items_start().child(label("Model"))
        .child(h_flex().flex_1().gap(6).flex_wrap()
          .when(Boolean(cat?.loading), (el) => el.child(div().text_size(tsz(12)).text_color(t.dim).child("…")))
          .children((cat?.models ?? []).map((m) => this.chip(`${prefix}-m-${m.id}`, m.name, m.id === model, (_e, cx) => pick(m.id, null, cx), t)))))
      .when(efforts.length > 0, (el) => el.child(h_flex().gap(8).items_start().child(label("Effort"))
        .child(h_flex().flex_1().gap(6).flex_wrap()
          .children(efforts.map((e) => this.chip(`${prefix}-e-${e}`, e, e === effort, (_ev, cx) => pick(null, e, cx), t))))));
  }

  newChat(t) {
    const { kind, machine } = this.cfg;
    const cat = this.loadCatalogCached(kind, machine);
    const model = this.cfg.model ?? cat?.model, effort = this.cfg.effort ?? cat?.effort;
    const folder = this.cfg.folder || this.defaultFolder(machine) || "~";
    const others = machines().filter((m) => m.name && m.layout === "ready").map((m) => m.name);
    const recent = (shared("chat.recent") ?? []).filter((r) => r.machine === machine && r.folder && r.folder !== folder);
    const running = terminals().filter((x) => agentKind(x) && x.state === "live");
    const label = (text) => div().pt(6).text_size(tsz(12)).font_semibold().text_color(t.muted).child(text);
    const form = v_flex().w_full().max_w(640).gap(10)
      .child(div().text_size(tsz(18)).font_semibold().child(this.starting ? "Starting…" : "New chat"))
      .child(label("Agent"))
      .child(h_flex().gap(6).children(Object.entries(AGENTS).map(([k, name]) => this.chip(`agent-${k}`, name, k === kind, (_e, cx) => {
        this.cfg = { ...this.cfg, kind: k, model: null, effort: null };
        this.loadCatalog(k, machine, cx);
        cx.notify();
      }, t))))
      .when(others.length > 0, (el) => el.child(label("Machine")).child(h_flex().gap(6).flex_wrap()
        .children([null, ...others].map((m) => this.chip(`machine-${m ?? "here"}`, m ?? "This computer", m === machine, (_e, cx) => {
          this.cfg = { ...this.cfg, machine: m, folder: null, model: null, effort: null };
          this.loadCatalog(this.cfg.kind, m, cx);
          cx.notify();
        }, t)))))
      .child(label("Folder"))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().px(10).py(6).rounded(8).bg(t.surface).border_1().border_color(t.border).text_size(tsz(12.5)).child(tilde(folder)))
        .when(!machine, (el) => el.child(this.button("pick-folder", "Choose…", (_e, cx) => cx.spawn(async (cx) => {
          const f = await pickFolder({ prompt: "Where should the agent work?" });
          if (f) { this.cfg = { ...this.cfg, folder: f }; cx.notify(); }
        }), t))))
      .when(recent.length > 0, (el) => el.child(h_flex().gap(6).flex_wrap().children(recent.map((r, n) =>
        this.chip(`recent-${n}`, tilde(r.folder) || "~", false, (_e, cx) => { this.cfg = { ...this.cfg, folder: r.folder }; cx.notify(); }, t)))))
      .child(label("Model and effort"))
      .child(this.modelChips("new", cat, model, effort, (m, e, cx) => {
        if (m) this.cfg = { ...this.cfg, model: m };
        if (e) this.cfg = { ...this.cfg, effort: e };
        cx.notify();
      }, t))
      .child(div().pt(4).text_size(tsz(12)).text_color(t.dim).child("Type your first message below, or press Start to begin without one."))
      .when(running.length > 0, (el) => el.child(label("Or continue a running agent")).children(running.map((a) =>
        h_flex().id(`pick-${a.address}`).gap(8).px(10).py(7).rounded(8).cursor_pointer().bg(t.surface).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.openBeside(a.address, cx))
          .child(div().flex_none().font_semibold().text_size(tsz(12.5)).child(AGENTS[agentKind(a)]))
          .child(div().flex_1().min_w(0).truncate().text_size(tsz(12)).text_color(t.dim).child(`${a.title || a.address} · ${tilde(a.foreground?.cwd ?? a.cwd ?? "")}`)))));
    return div().id("new-scroll").flex_1().min_h(0).overflow_y_scrollbar()
      .child(h_flex().w_full().justify_center().px(24).py(24).child(form));
  }

  header(term, t) {
    const { kind } = this.current();
    const mine = this.myPane();
    const hidden = mine ? this.termHidden(mine) : true;
    const termTip = !mine ? "Open the agent's terminal" : hidden ? "Show the agent's terminal beside the chat" : "Hide the agent's terminal (the chat keeps the session)";
    // ushi-naruse: icon buttons, their meaning in the tooltip.
    const iconBtn = (id, icon, tip, on, action) => div().id(id).flex_none().size(24).flex().items_center().justify_center().rounded(6)
      .cursor_pointer().text_color(on ? t.foreground : t.muted).when(on, (el) => el.bg(t.hover))
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click(action)
      .child(svg(`mods/ushi-naruse/icons/${icon}.svg`).size(15));
    const btn = (id, text, action) => div().id(id).flex_none().px(8).py(3).rounded(6).cursor_pointer().text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(text);
    // ushi-naruse: folded into nested-tabs' row, only the search bar is left here.
    const folded = this.folded(mine);
    return v_flex().flex_none().when(!folded || Boolean(this.searching), (el) => el.border_b(1).border_color(t.border)).bg(t.chrome)
      .when(!folded, (el) => el.child(h_flex().h(32).px(12).gap(8).items_center().text_size(tsz(12))
        .child(div().flex_none().font_semibold().child(AGENTS[kind] ?? "Terminal"))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child([this.t?.title, this.term].filter(Boolean).join(" · ")))
        .child(div().id("search").flex_none().size(24).flex().items_center().justify_center().rounded(6).cursor_pointer()
          .text_color(this.searching ? t.foreground : t.muted).when(Boolean(this.searching), (el) => el.bg(t.hover))
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(`Search (${shortcut("F")})`)
          .on_click((_e, cx) => (this.searching ? this.closeSearch(cx) : this.openSearch(cx)))
          .child(svg("mods/ushi-naruse/icons/search.svg").size(14)))
        // ushi-naruse: the chat's text size (A−, its size, A+); the size goes back to the
        // terminals' on a click.
        .child(h_flex().flex_none().items_center().gap(1)
          .child(btn("font-down", "A−", () => this.setFont(-1)).tooltip("Smaller text in chats"))
          .child(div().id("font-size").flex_none().px(4).text_color(shared(FONT_KEY) ? t.foreground : t.dim).cursor_pointer()
            .tooltip(shared(FONT_KEY) ? `Chat text ${Math.round(chatFont())} px (terminals ${Math.round(termFont())}): click to match them` : `Chat text matches the terminals (${Math.round(termFont())} px)`)
            .on_click(() => this.setFont(0)).child(String(Math.round(chatFont()))))
          .child(btn("font-up", "A+", () => this.setFont(1)).tooltip("Larger text in chats")))
        .child(iconBtn("go-term", "terminal-side", termTip, Boolean(mine) && !hidden, (_e, cx) => this.toggleTerminal(cx)))
        // ushi-naruse: in a tab, not a dock subtab (dock-tabs' menu has its own).
        .when(!props()?.dockName, (el) => el.child(iconBtn("back-term", "terminal-window",
          "Close this chat and continue in the terminal (the session keeps running)", false, (_e, cx) => this.backToTerminal(cx))))))
      .when(Boolean(this.searching) && (this.shown(), true), (el) => el.child(h_flex().id("search-bar").key_context("ChatSearch")
        .on_action("chat_search_close", (_e, cx) => this.closeSearch(cx))
        .h(38).px(12).gap(8).items_center().border_t(1).border_color(t.border).bg(t.background)
        .child(div().flex_1().child(Input.new(this.search).w_full().h(28).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(tsz(12.5))))
        .child(div().flex_none().text_size(tsz(12)).text_color(t.dim).child(this.search.value().trim() ? `${this.matches ?? 0} match${this.matches === 1 ? "" : "es"}` : ""))
        .child(div().id("search-close").flex_none().px(6).py(2).rounded(5).cursor_pointer().text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.closeSearch(cx)).child("×"))));
  }

  // ushi-naruse: whether nested-tabs draws this chat's header in its pane's row.
  folded(mine) {
    if (props()?.dockName || !mine) return false;
    const list = shared(FOLDED_KEY);
    return Array.isArray(list) && list.includes(mine.pane);
  }

  // ushi-naruse: what the header says, for nested-tabs (HEADS_KEY). Called from render;
  // writes only on a change, after the render, and drops panes this window no longer has.
  publishHead(cx) {
    const mine = this.dialog || props()?.dockName ? null : this.myPane();
    if (!mine || !cx) return;
    const { kind } = this.current();
    // herdr-mods (spec 023): in a native stack the terminal is "on" while its member is shown.
    const agent = this.nativeAgent(mine);
    const hidden = agent ? !agent.stack.shown : this.termHidden(mine);
    const head = {
      agent: AGENTS[kind] ?? "Terminal",
      sub: [this.t?.title, this.term].filter(Boolean).join(" · "),
      font: Math.round(chatFont()), fontSet: Boolean(shared(FONT_KEY)), termFont: Math.round(termFont()),
      termOn: !hidden, searching: Boolean(this.searching),
    };
    const json = JSON.stringify([mine.pane, head]);
    if (json === this.headJson) return;
    this.headJson = json;
    cx.timer.after(1, () => {
      const live = new Set(panes().map((p) => p.pane));
      const all = shared(HEADS_KEY) ?? {};
      const next = Object.fromEntries(Object.entries(all).filter(([k]) => live.has(k) && k !== mine.pane));
      next[mine.pane] = head;
      setShared(HEADS_KEY, next);
    });
  }

  // The permission mode, left of the model: a button whose menu
  // opens upward. The riskier modes show in the warning color.
  modeMenu(term, t) {
    const { kind, mode } = this.current();
    if (!kind) return div();
    const modes = modesOf(kind);
    const now = modes.find((m) => m.id === mode);
    const risky = mode === "bypassPermissions" || mode === "full";
    const busy = kind === "codex" && term?.status === "working";
    const item = (m) => h_flex().id(`pm-${m.id}`).px(10).py(5).gap(8).rounded(6).text_size(tsz(12.5)).text_color(busy ? t.dim : t.foreground)
      .when(!busy, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.showModes = false; this.setMode(m, cx); cx.notify(); }))
      .child(div().w(12).flex_none().text_color(t.accent).child(m.id === mode ? "✓" : ""))
      .child(v_flex().flex_1().min_w(0).child(div().child(m.label)).child(div().text_size(tsz(11)).text_color(t.dim).child(m.desc)));
    const menu = v_flex().w(300).p(4).rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_lg()
      .child(div().px(10).pt(8).pb(4).text_size(tsz(11)).font_semibold().text_color(t.dim).child("Permissions"))
      .children(modes.map(item))
      .when(busy, (el) => el.child(div().px(10).py(6).text_size(tsz(11)).text_color(t.dim).child("Codex can switch once it stops working.")));
    return Popover.new("mode-menu").anchor("bottom_right").open(Boolean(this.showModes))
      .on_open_change((open, cx) => { this.showModes = open; if (open) this.readMode(cx); cx.notify(); })
      .trigger(div().id("mode").flex_none().h(30).px(10).flex().items_center().gap(5).rounded_full().cursor_pointer().text_size(tsz(12.5))
        .when(Boolean(this.showModes), (el) => el.bg(t.hover))
        .text_color(risky ? t.blocked : this.showModes ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover).text_color(risky ? t.blocked : t.foreground))
        .child(div().child(now?.label ?? "Permissions")).child(div().text_color(t.dim).text_size(tsz(10)).child("⌄")))
      .content(menu);
  }

  // How full the session's context window is, beside the model: tokens used by
  // the latest reply of the log, and the model's window (the log's when it has one).
  contextGauge(t) {
    const m = contextMeter(this.t?.context, this.t?.model ?? this.current().model);
    if (!m) return div();
    const color = m.level === "full" ? t.ansi1 : m.level === "high" ? t.blocked : t.dim;
    return div().px(6).text_size(tsz(11.5)).text_color(color).child(m.percent == null ? m.text : `${m.text} context`);
  }

  // The model and effort of the running session: a button in the message bar
  // whose menu opens upward.
  modelMenu(term, t) {
    const { cat, model, effort } = this.current();
    const name = [modelName(cat?.models, model), effort].filter(Boolean).join(" · ");
    if (!name) return div();
    const label = h_flex().gap(5).items_center()
      .child(div().text_color(t.foreground).child(this.switching ? "Switching…" : modelName(cat?.models, model)))
      .when(Boolean(effort) && !this.switching, (el) => el.child(div().text_color(t.dim).child(effort)))
      .when(Boolean(cat?.advisor) && !this.switching, (el) => el.child(div().text_color(t.dim).child(`· advisor ${modelName(cat.models, cat.advisor)}`)))
      .child(div().text_color(t.dim).text_size(tsz(10)).child("⌄"));
    const efforts = cat?.models.find((m) => m.id === model)?.efforts ?? [];
    const pick = (m, e) => (_ev, cx) => { this.showModels = false; this.applyModel(m, e, cx); };
    const advise = (m) => (_ev, cx) => {
      this.showModels = false;
      const was = cat.advisor;
      cat.advisor = m;
      cx.notify();
      cx.spawn(async (cx) => {
        try { await setAdvisor(m, machineOf(this.term)); }
        catch (e) { cat.advisor = was; this.error = `Advisor: ${e?.message ?? e}`; cx.notify(); }
      });
    };
    const heading = (text) => div().px(10).pt(8).pb(4).text_size(tsz(11)).font_semibold().text_color(t.dim).child(text);
    const item = (id, text, selected, action) => h_flex().id(id).px(10).py(5).gap(8).rounded(6).cursor_pointer().text_size(tsz(12.5))
      .text_color(t.foreground).hover((s) => s.bg(t.hover)).on_click(action)
      .child(div().w(12).flex_none().text_color(t.accent).child(selected ? "✓" : ""))
      .child(div().flex_1().child(text));
    const menu = v_flex().w(240).p(4).rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_lg()
      .child(heading("Model"))
      .children((cat?.models ?? []).map((m) => item(`mm-${m.id}`, m.name, m.id === model, pick(m.id, null))))
      .when(efforts.length > 0, (el) => el.child(div().h(1).mx(6).my(4).bg(t.border)).child(heading("Effort"))
        .children(efforts.map((e) => item(`me-${e}`, e, e === effort, pick(null, e)))))
      .when(this.agentKind() === "claude" && Boolean(cat?.models?.length), (el) => el.child(div().h(1).mx(6).my(4).bg(t.border)).child(heading("Advisor"))
        .child(item("ma-off", "Off", !cat.advisor, advise(null)))
        .children(cat.models.map((m) => item(`ma-${m.id}`, m.name, m.id === cat.advisor, advise(m.id)))))
      .when(term?.status === "working", (el) => el.child(div().px(10).py(6).text_size(tsz(11)).text_color(t.dim).child("The agent is busy; a switch waits in its queue.")));
    return Popover.new("model-menu").anchor("bottom_right").open(Boolean(this.showModels))
      .on_open_change((open, cx) => { this.showModels = open; cx.notify(); })
      .trigger(div().id("model").flex_none().h(30).px(10).flex().items_center().rounded_full().cursor_pointer().text_size(tsz(12.5))
        .when(Boolean(this.showModels), (el) => el.bg(t.hover)).text_color(this.showModels ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).child(label))
      .content(menu);
  }

  body(t) {
    this.settle();
    // ushi-naruse (spec 009): a row asked for from the background strip, older than
    // what's shown, is shown first.
    if (this.seek) {
      const all = this.shown().ents, at = all.findIndex((e) => e.key === this.seek);
      if (at >= 0 && at < all.length - this.limit) this.limit = all.length - at;
    }
    const { start, ents } = this.shown();
    const shown = ents.slice(start);
    // The live reply, decided before the rows are drawn: it settles which reply holds
    // which element id this frame.
    const live = this.streamShown();
    // The running card's call in the log, drawn once, as the card (tools()).
    this.runAt = this.runCall();
    if (this.tracing) this.trace(shown, live);
    this.scrollState = this.readScroll();
    const follow = this.stick || (this.off <= 1 && !this.scrolledWithin(300));
    let lastUser = -1;
    for (let i = shown.length - 1; i >= 0; i--) if (shown[i].kind === "user" && !shown[i].command) { lastUser = i; break; }
    const head = shown.slice(0, lastUser + 1), tail = shown.slice(lastUser + 1);
    this.lastUserEntry = lastUser >= 0 ? shown[lastUser] : null;
    // The conversation sits in a centered column as wide as the message card.
    const side = Math.max(18, Math.round((this.width - COLUMN) / 2) + 16);
    const lead = 1 + (start > 0 ? 1 : 0) + (start === 0 && this.truncated ? 1 : 0);
    const afterRow = lead + head.length, endRow = afterRow + 1;
    this.liveEnd = endRow; this.liveTheme = t; this.liveMounted = Boolean(this.typedLive(live));
    this.lastUserRow = lastUser >= 0 ? lead + lastUser : null;
    const content = v_flex().id("content").size_full().overflow_y_scrollbar().track_scroll(this.chatScroll)
      .pl(side).pr(side + EXTRA_RIGHT).pt(18).gap(16)
      .on_scroll_wheel((_e, cx) => { this.stick = false; this.wheelAt = Date.now(); this.scrolled(cx); })
      .child(div().flex_1())
      .when(start > 0, (el) => el.child(h_flex().flex_none().w_full().justify_center().child(
        div().id("earlier").px(10).py(4).rounded(8).cursor_pointer().bg(t.surface).text_size(tsz(12)).text_color(t.muted)
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.limit += PAGE; this.cacheShown(cx); cx.notify(); })
          .child(`Show earlier (${start})`))))
      // herdr-mods (spec 032): the log is longer than was read: read it again with four
      // times the window (16 MB, then 64 MB); past that, only said.
      .when(start === 0 && Boolean(this.truncated), (el) => el.child(h_flex().flex_none().w_full().justify_center()
        .child((this.window ?? TAIL_BYTES) < MAX_WINDOW
          ? div().id("load-earlier").px(10).py(4).rounded(8).cursor_pointer().bg(t.surface).text_size(tsz(12)).text_color(t.muted)
            .hover((s) => s.bg(t.hover)).tooltip("The log is longer than what was read: read more of it")
            .on_click((_e, cx) => this.loadEarlier(cx)).child("Load earlier history")
          : div().text_size(tsz(11.5)).text_color(t.dim).child("Older history is in the log but not loaded"))))
      // ushi-naruse (R15): your last message, and everything after it, are measured so
      // the message can be pinned at the top once it scrolls past it.
      .children(head.map((e, n) => (n === lastUser
        ? div().id(`last-user-${e.key}`).flex_none().w_full().on_size_change((size) => { this.lastUserH = size.height; this.heights[e.key] = size.height; })
          .child(this.entry(e, t, n === shown.length - 1))
        : this.measured(e, this.entry(this.drawnAs(e), t, n === shown.length - 1)))))
      .child(v_flex().id("after-last-user").flex_none().w_full().gap(16)
        .on_size_change((size, cx) => { this.afterH = size.height; if (this.atBottom()) { this.stick = true; cx.notify(); } })
        .children(tail.map((e, n) => this.measured(e, this.entry(this.drawnAs(e), t, head.length + n === shown.length - 1))))
        .when(this.liveMounted, (el) => el.child(liveRow(this)))
        .when(Boolean(this.running) && !this.runAt, (el) => el.child(this.runningView(t)))
        .children(this.pending.map((p, i) => this.queued(p, i, t))))
      .child(div().id("end").flex_none().h(2));

    if (this.seek) this.seekRow(shown, (i) => (i <= lastUser ? lead + i : afterRow));
    else if (follow) { this.chatScroll.scroll_to_item(endRow); this.stick = false; this.off = 0; this.scrollState = `false/false/${this.pinVisible()}`; }

    const scroll = div().id("scroll").relative().flex_1().min_h(0).overflow_hidden()
      // The chat's own menu (Export, spec 026) where no row opened one.
      .on_mouse_down("right", (ev, cx) => { if (!this.ctx?.fresh) this.openMenu(ev, { kind: "chat" }, cx); })
      // The width sizes what is drawn (w(), px()), which the app zooms again: kept
      // unzoomed, or at zoom 1.3 a long message's bubble ran past the pane's edge.
      .on_size_change((size, cx) => {
        this.viewH = size.height; this.width = size.width / (Number(settings()?.zoom) || 1); cx.notify();
      })
      .child(content)
      .when(Boolean(this.copied), (el) => el.child(this.copiedPill(t)));

    // ushi-naruse (R15): your last message, pinned at the top once its top scrolls out
    // of view (it stays in place below).
    const pin = this.pinned(side, t);
    if (pin) scroll.child(pin);

    if (this.off > 40) {
      scroll.child(div().id("latest").absolute().bottom(12).right(16).px(10).py(5).rounded(12).cursor_pointer()
        .bg(t.popover).border_1().border_color(t.border).text_size(tsz(12)).text_color(t.foreground)
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.toBottom(); cx.notify(); }).child("↓ Latest"));
    }
    if (!this.t) {
      const term = this.terminal(), name = AGENTS[agentKind(term)] ?? "The agent";
      const asking = Boolean(this.screen) && (term?.status === "blocked" || Boolean(parsePrompt(this.screen, this.agentKind())));
      const msg = this.error
        ?? (!term ? (this.unknownMachine() ? `Can't find this chat's agent from this window (it was opened on ${this.term}).` : "This chat's agent has ended.") : asking ? `${name} needs an answer before it starts:`
          : term.status === "working" ? `${name} is working…`
          : this.missing ? `${name} is ready. Type your first message below.` : "Loading…");
      scroll.child(v_flex().absolute().inset_0().items_center().justify_center().gap(14).p(24)
        .child(div().text_color(t.dim).child(msg))
        .when(asking, (el) => el.child(div().w_full().max_w(720)
          .child(this.promptBox("The agent is asking:", t)))));
    }
    return scroll;
  }

  // A question read off the terminal (prompt.js parsePrompt), for the prompt box and
  // the terminal panel: a form's tabs, a review page's answers, the question, and the
  // choices, each with its description under it. Text wraps in the column. In a form,
  // the choices keep the room of its tallest question so far, so stepping between
  // questions doesn't move the chat; while an answer goes through, the old ones dim.
  questionView(q, id, pick, t) {
    const busy = id === "choice" && this.answering;
    const form = q.tabs ? q.tabs.map((x) => x.label).join("\u0000") : null;
    if (form !== this.formRoom?.form) this.formRoom = { form, rows: 0, details: false };
    if (form) {
      this.formRoom.rows = Math.max(this.formRoom.rows, q.options.length + (q.review?.length ?? 0));
      this.formRoom.details ||= Boolean(q.details);
    }
    const row = tsz(12.5) * 1.5 + 18 + (this.formRoom.details ? tsz(11.5) * 1.5 + 2 : 0);
    return v_flex().w_full().min_w(0).gap(10).when(busy, (el) => el.opacity(0.55))
      .when(Boolean(q.tabs), (el) => el.child(h_flex().gap(6).flex_wrap().items_center().text_size(tsz(11.5)).children(q.tabs.map((x, i) =>
        h_flex().id(`${id}-tab-${i}`).px(8).py(2).gap(5).rounded(6).items_center().border_1()
          .border_color(x.current ? t.accent : t.border).bg(x.current ? t.selected : t.surface)
          .text_color(x.current ? t.foreground : x.done ? t.muted : t.dim)
          .child(div().text_color(x.done ? t.ansi2 : t.dim).child(x.done ? "✓" : x.current ? "•" : "○"))
          .child(x.label)))))
      .when(Boolean(q.title), (el) => el.child(div().font_semibold().text_size(tsz(12.5)).child(q.title)))
      .when(Boolean(q.review?.length), (el) => el.child(v_flex().w_full().min_w(0).gap(8).px(12).py(10).rounded(8).bg(t.surface)
        .children(q.review.map((r) => v_flex().w_full().min_w(0).gap(2)
          .child(div().w_full().min_w(0).text_size(tsz(11.5)).text_color(t.dim).child(r.question))
          .child(h_flex().w_full().min_w(0).gap(6).items_start().text_size(tsz(12.5))
            .child(div().flex_none().text_color(t.accent).child("→"))
            .child(div().flex_1().min_w(0).child(r.answer || "(no answer)")))))))
      .when(Boolean(q.call), (el) => el.child(this.callView(q.call, id, t)))
      // Drawn as a reply is (spec 025): a Mermaid block as its diagram, code with Copy.
      .when(Boolean(q.question), (el) => el.child(div().w_full().min_w(0).text_size(tsz(12.5)).child(this.reply({ key: `${id}-q`, text: q.question }, t))))
      .child(v_flex().w_full().min_w(0).gap(6).when(Boolean(form), (el) => el.min_h(Math.max(0, this.formRoom.rows - (q.review?.length ?? 0)) * (row + 6)))
        .children(q.options.map((o, n) => id === "choice" && this.typing?.n === n && OWN_ANSWER.test(o)
          // "Type something." chosen: the row is the answer's field.
          ? h_flex().id(`${id}-${n}`).w_full().min_w(0).px(12).py(6).gap(10).items_center().rounded(8).border_1()
            .border_color(t.accent).bg(t.background)
            .on_key_down((e, cx) => { if (e.key === "escape") { this.typing = null; cx.stop_propagation(); this.input.focus(); cx.notify(); } })
            .child(div().flex_none().w(16).text_size(tsz(12.5)).text_color(t.dim).child(String(n + 1)))
            .child(div().flex_1().min_w(0).child(Input.new(this.ownAnswer).text_size(tsz(12.5))))
            .child(this.button(`${id}-own-send`, "Send", (_e, cx) => this.sendOwn(cx), t))
          : h_flex().id(`${id}-${n}`).w_full().min_w(0).px(12).py(8).gap(10).items_start().rounded(8).cursor_pointer().border_1()
            .border_color(n === q.selected ? t.accent : t.border).bg(n === q.selected ? t.selected : t.surface)
            .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              if (busy) return;
              if (id === "choice" && OWN_ANSWER.test(o)) { this.typing = { n, from: q.selected }; this.ownAnswer.set_value(""); cx.timer.after(1, () => this.ownAnswer.focus()); cx.notify(); return; }
              pick(n, cx);
            })
            .child(div().flex_none().w(16).text_size(tsz(12.5)).text_color(t.dim).child(String(n + 1)))
            // A pick-any question: each choice's box (a click ticks or unticks it).
            .when(q.checks?.[n] != null, (el) => el.child(div().flex_none().text_size(tsz(13)).text_color(q.checks[n] ? t.accent : t.dim).child(q.checks[n] ? "☑" : "☐")))
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().w_full().min_w(0).text_size(tsz(12.5)).child(o))
              .when(Boolean(q.details?.[n]), (d) => d.child(div().w_full().min_w(0).text_size(tsz(11.5)).text_color(t.dim).child(q.details[n]))))))
        // The selected choice's preview, as written (spec 025 R2).
        .when(Boolean(q.previews?.[q.selected]), (el) => el.child(div().w_full().min_w(0).text_size(tsz(11.5)).text_color(t.muted)
          .when(Boolean(settings().font_family), (d) => d.font_family(settings().font_family))
          .child(this.markdown(`${id}-preview`, "~~~~text\n" + q.previews[q.selected] + "\n~~~~"))))
        // A pick-any question goes on with its own item under the choices.
        .when(Boolean(q.next), (el) => el.child(h_flex().w_full().justify_end()
          .child(h_flex().id(`${id}-next`).px(14).py(6).gap(6).items_center().rounded(8).cursor_pointer().border_1()
            .border_color(q.selected === q.options.length ? t.accent : t.border).bg(q.selected === q.options.length ? t.selected : t.surface)
            .text_size(tsz(12.5)).font_medium().hover((x) => x.bg(t.hover))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { if (!busy) pick(q.options.length, cx); })
            .child("Next").child(div().text_color(t.dim).child("→"))))));
  }

  // What a permission prompt asks about, as the agent wrote it (spec 025 R3): the tool,
  // a command in a code block with its description, a file and its change or text, or
  // the input's fields.
  callView(c, id, t) {
    const i = c.input ?? {};
    let body;
    if (c.command) body = "```sh\n" + c.command + "\n```" + (c.description ? "\n\n" + c.description : "");
    else if (typeof i.old_string === "string" || typeof i.new_string === "string") {
      const lines = (s, p) => String(s ?? "").split("\n").map((l) => p + l);
      body = "`" + c.file + "`\n\n```diff\n" + [...lines(i.old_string, "-"), ...lines(i.new_string, "+")].join("\n") + "\n```";
    } else if (typeof i.content === "string") {
      const all = i.content.split("\n"), head = all.slice(0, 12);
      body = "`" + c.file + "`\n\n~~~~text\n" + head.join("\n") + (all.length > 12 ? `\n… ${all.length - 12} more lines` : "") + "\n~~~~";
    } else body = "~~~~text\n" + Object.entries(i).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n") + "\n~~~~";
    return v_flex().w_full().min_w(0).gap(6).px(12).py(10).rounded(8).bg(t.surface)
      .child(div().text_size(tsz(11.5)).font_semibold().text_color(t.muted).child(c.title || c.name))
      .child(div().w_full().min_w(0).text_size(tsz(12.5)).child(this.markdown(`${id}-call`, body)));
  }

  // The typed answer for "Type something.": the selection moved to that choice, then
  // the text typed there and sent.
  sendOwn(cx) {
    const text = this.ownAnswer.value().trim(), at = this.typing;
    if (!text || !at) return;
    this.ownAnswer.set_value("");
    this.answer(choose(at.from, at.n).slice(0, -1), cx, text, true);
  }

  // Keys for the agent's question, the question kept on screen (dimmed) until its
  // terminal shows the next screen: a form stays "blocked" from one question to the
  // next, so nothing else would read it soon.
  // pick: the keys pick a choice of the question as drawn (moves counted from its
  // selection), so they go only if the terminal still asks that, selection and all;
  // otherwise the chat shows what it asks now. Plain keys (↑ ↓ Enter Esc) always go.
  answer(keys, cx, text = null, pick = false) { // text: an answer typed for "Type something."
    const before = this.screen, term = this.term;
    this.typing = null;
    this.answering = true;
    cx.notify();
    cx.spawn(async (cx) => {
      if (pick) {
        const sig = (screen) => { const q = parsePrompt(screen, this.agentKind()); return q ? JSON.stringify([q.question, q.options, q.selected]) : null; };
        const fresh = await this.readAsk(term);
        if (fresh !== null && sig(fresh) !== sig(before)) {
          this.answering = false;
          if (this.term === term) this.screen = fresh;
          notify({ title: "The question changed", body: "Nothing was sent: pick again from what it asks now", level: "warning", timeout: 4000 });
          return cx.notify();
        }
      }
      if (keys.length) await hc(["keys", term, ...keys]).catch(() => null);
      // Your own answer: typed into the choice's field and sent (hc send presses Enter;
      // --force, as the agent is blocked on this very question).
      if (text) await hc(["send", "--force", term, text]).catch(() => null);
      // The next screen: a question again, or the agent moving on. A half-drawn one
      // in between (no menu yet, still "blocked") would show as a raw terminal dump.
      let now = before;
      const drawing = (s) => s === before || (!parsePrompt(s, this.agentKind()) && !menuAtBottom(s) && this.terminal()?.status === "blocked");
      for (let i = 0; i < 12 && drawing(now) && this.term === term; i++) {
        await cx.sleep(150);
        now = (await this.readAsk(term)) ?? now;
      }
      this.answering = false;
      // The next screen; a menu the agent opened on its own is asked again whether it's
      // still there. A finished question also changes the agent's status, which check()
      // follows.
      if (this.term === term && now !== before) {
        if (this.idleAsk) { this.idleAsk = menuAtBottom(now); this.screen = this.idleAsk ? now : null; }
        else this.screen = now;
      }
      cx.notify();
    });
  }

  // A question read off the screen, filled in from the tool call it asks about (spec
  // 025): Claude Code logs the call before it asks. Codex's questions as read.
  asked(q) {
    return q && this.current().kind === "claude" ? withCall(q, this.t?.pending?.()) : q;
  }

  // A question on the agent's terminal: its text, and its choices as buttons
  // that move the selection there and confirm. Without a menu, the screen itself.
  promptBox(title, t) {
    const form = this.idleAsk === "form";
    const q = form ? null : this.asked(parsePrompt(this.screen, this.agentKind()));
    const key = (k, label) => this.button(`key-${k}`, label, (_e, cx) => this.answer([k], cx), t);
    const mono = settings().font_family;
    const lines = (this.screen ?? "").split("\n").filter((l, i, a) => l.trim() || (i > 0 && a[i - 1].trim()));
    return v_flex().w_full().min_w(0).p(12).gap(10).rounded(10).border_1().border_color(t.blocked).bg(t.background)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).font_semibold().text_size(tsz(12.5)).text_color(t.blocked).child(title))
        .child(this.button("go-term2", "Show terminal", (_e, cx) => this.showTerminal(cx), t)))
      .when(Boolean(q), (el) => el.child(this.questionView(q, "choice", (n, cx) => this.answer(choose(q.selected, n), cx, null, true), t)))
      // The screen as it is: its lines are the terminal's width, so it scrolls sideways.
      .when(!q && !lines.length, (el) => el.child(div().text_size(tsz(12)).text_color(t.dim).child("Reading the question off the terminal…")))
      .when(!q && lines.length > 0, (el) => el.child(div().id("screen-x").w_full().min_w(0).max_h(320).overflow_scrollbar().text_size(tsz(11.5)).text_color(t.muted)
        .when(Boolean(mono), (d) => d.font_family(mono))
        .child(this.markdown("screen", "~~~~text\n" + lines.slice(-24).join("\n") + "\n~~~~"))))
      .child(h_flex().gap(6).flex_wrap()
        .when(!q && lines.length > 0, (el) => el.child(key("up", "↑")).child(key("down", "↓"))
          .when(form, (el) => el.child(key("left", "←")).child(key("right", "→")))
          .child(key("enter", "Enter")))
        .child(key("esc", "Esc")));
  }

  // The message box: one card with the text on top and its controls under it.
  footer(term, t) {
    if (this.unmounted && !this.dialog) return v_flex().flex_none().bg(t.background).px(16).pb(14)
      .child(h_flex().w_full().justify_center().child(this.mountBanner(t)));
    const status = term?.status;
    const working = status === "working";
    const typed = Boolean(this.input.value().trim()) || this.attach.length > 0;
    // A command chosen from the menu: what it takes, under the message box.
    const chosen = !this.dialog && !this.slash() && this.input.content().tokens.length > 0 ? this.typedCommand() : null;
    const stop = working && !typed && !this.dialog;
    const icon = (id, text, action, on) => div().id(id).flex_none().size(30).rounded_full().flex().items_center().justify_center()
      .cursor_pointer().text_size(tsz(16)).text_color(t.muted).when(Boolean(on), (el) => el.bg(t.hover))
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(text);
    const card = v_flex().w_full().max_w(COLUMN).rounded(18).border_1().relative().border_color(this.glow?.border(t) ?? (this.inputFocused ? "#00000000" : t.border)) // ANIM-REDRAW:
      .bg(t.background).shadow_sm()
      // Claude's suggested next message (ushi-naruse): click or Tab to edit it (the cursor
      // at its end); Send sends it as it is, without leaving the mouse.
      .when(Boolean(this.suggestion) && !typed && !this.dialog, (el) => el.child(h_flex().id("suggestion").px(14).pt(10).gap(8)
        .items_center().cursor_pointer().text_size(tsz(12.5)).text_color(t.dim).hover((s) => s.text_color(t.muted))
        .tooltip("Claude's suggestion: click or Tab to edit it")
        .on_click((_e, cx) => this.acceptSuggestion(cx))
        .child(div().flex_1().min_w(0).truncate().child(this.suggestion ?? ""))
        .child(div().flex_none().px(5).rounded(4).border_1().border_color(t.border).text_size(tsz(10.5)).child("Tab"))
        .child(div().id("suggestion-send").flex_none().px(8).py(1).rounded(6).relative().text_color(ON_GRADIENT).child(gradFill(6)) // ANIM-REDRAW:
          .text_size(tsz(11.5)).hover((s) => s.opacity(0.85)).tooltip("Send it as it is")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.acceptSuggestion(cx); this.send(cx); })
          .child("Send ↑"))))
      .when(this.attach.length > 0, (el) => el.child(h_flex().px(12).pt(12).gap(8).flex_wrap().children(this.attach.map((a, n) =>
        div().relative()
          .child(a.image ? this.img(a.image.ref, t, 96, 72) : div().px(10).py(8).rounded(8).bg(t.raised).text_size(tsz(11.5)).child(a.name))
          .child(div().id(`rm-${n}`).absolute().top(-6).right(-6).size(18).rounded_full().flex().items_center().justify_center()
            .bg(t.foreground).text_color(t.background).text_size(tsz(11)).cursor_pointer().hover((s) => s.opacity(0.8))
            .on_click((_e, cx) => { this.attach.splice(n, 1); cx.notify(); }).child("×"))))))
      .when(Boolean(this.showEmoji), (el) => el.child(h_flex().px(10).pt(10).gap(2).flex_wrap().children(PICKER.map((e, n) =>
        div().id(`emoji-${n}`).size(30).rounded(6).flex().items_center().justify_center().text_size(tsz(17)).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_ev, cx) => { this.input.replace(e); this.input.focus(); cx.notify(); }).child(e)))))
      .child(div().id("composer").w_full()
        .when(Boolean(this.slash()), (el) => el.key_context(this.slash().nav ? "ChatMenuNav" : "ChatMenu"))
        .when(!this.slash() && (Boolean(this.emojiMenu()) || Boolean(this.mentionMenu())), (el) => el.key_context("ChatMenu"))
        .when(!this.slash() && this.panelLive(), (el) => el.key_context("ChatPanel"))
        .when(this.recallLive(), (el) => el.key_context("ChatHistory"))
        .on_action("chat_menu_up", (_e, cx) => this.menuKey({ keystroke: "up" }, cx))
        .on_action("chat_menu_down", (_e, cx) => this.menuKey({ keystroke: "down" }, cx))
        .on_action("chat_menu_left", (_e, cx) => this.menuKey({ keystroke: "left" }, cx))
        .on_action("chat_menu_escape", (_e, cx) => this.menuKey({ keystroke: "escape" }, cx))
        .on_action("chat_menu_tab", (_e, cx) => { if (this.tabTakes()) this.menuKey({ keystroke: "tab" }, cx); else cx.propagate(); })
        .on_action("chat_menu_right", (_e, cx) => this.menuKey({ keystroke: "right" }, cx))
        .on_key_down((e, cx) => this.menuKey(e, cx))
        .child(Textarea.new(this.input).w_full().px(16).pt(14).pb(6).border_0().when(Boolean(this.glow?.shown), (el) => el.rounded(GLOW_RADIUS)).bg(t.background).text_size(tsz(13.5)).text_color(t.foreground)
          .token((tk) => div().px(6).rounded(6).bg(t.selected).text_color(t.accent).font_medium().child(tk.token.label ?? tk.token.text))))
      .when(Boolean(chosen), (el) => el.child(h_flex().px(16).pb(2).gap(8).text_size(tsz(11.5)).text_color(t.dim)
        .when(Boolean(chosen?.hint), (r) => r.child(div().flex_none().child(chosen.hint)))
        .child(div().flex_1().min_w(0).truncate().child(chosen?.desc ?? ""))))
      .child(h_flex().px(8).pb(8).gap(4).items_center()
        .child(icon("attach", "+", (_e, cx) => this.pickFiles(cx)))
        .child(icon("emoji", "☺", (_e, cx) => { this.showEmoji = !this.showEmoji; cx.notify(); }, this.showEmoji))
        .child(div().flex_1())
        .when(!this.dialog && Boolean(this.term), (el) => el.child(this.modeMenu(term, t)).child(this.contextGauge(t)).child(this.modelMenu(term, t)))
        .child(div().id("send").flex_none().size(32).rounded_full().flex().items_center().justify_center().cursor_pointer()
          .text_size(tsz(stop ? 12 : 16)).font_semibold()
          .relative().bg(stop || typed || this.dialog ? "#00000000" : t.raised).when(stop || typed || Boolean(this.dialog), (el) => el.child(gradFill(16, "FF", 0.5))) // ANIM-REDRAW:
          .text_color(stop || typed || this.dialog ? ON_GRADIENT : t.dim)
          .hover((s) => s.opacity(0.85))
          .tooltip(stop ? "Stop" : this.dialog ? "Start" : "Send")
          .on_click((_e, cx) => (stop ? hc(["interrupt", this.term]) : this.send(cx)))
          .child(stop ? "■" : "↑")))
      .when(this.inputFocused && !this.glow?.shown, (el) => el.child(gradRing(18, "FF", 1, 1))); // ANIM-REDRAW:
    const strip = this.backgroundStrip(t);
    return v_flex().flex_none().bg(t.background).px(16).pb(14).gap(8)
      .when(Boolean(strip), (el) => el.child(strip))
      .when(working, (el) => el.child(h_flex().w_full().justify_center().child(this.workingLine(term, t))))
      .when((status === "blocked" || Boolean(this.idleAsk)) && Boolean(this.t) && !this.authLost, (el) => el.child(h_flex().w_full().justify_center()
        .child(div().w_full().max_w(COLUMN).child(this.promptBox("The agent is asking:", t)))))
      .when(status === "blocked" && Boolean(this.authLost), (el) => el.child(h_flex().w_full().justify_center()
        .child(h_flex().w_full().max_w(COLUMN).px(6).gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(tsz(12)).text_color(t.blocked)
            .child("Claude's login expired. Run /login (here or in any Claude session), then send your message again."))
          .child(this.button("go-term-auth", "Show terminal", (_e, cx) => this.showTerminal(cx), t)))))
      .when(Boolean(this.error), (el) => el.child(h_flex().w_full().justify_center()
        .child(div().w_full().max_w(COLUMN).px(6).text_size(tsz(11.5)).text_color(t.blocked).child(this.error))))
      .when(Boolean(this.panelView(t)), (el) => el.child(this.panelView(t)))
      .when(Boolean(this.slash()), (el) => el.child(h_flex().w_full().justify_center().child(this.commandMenu(t))))
      .when(!this.slash() && Boolean(this.emojiMenu()), (el) => el.child(h_flex().w_full().justify_center().child(this.emojiView(t))))
      .when(!this.slash() && Boolean(this.mentionMenu()), (el) => el.child(h_flex().w_full().justify_center().child(this.mentionView(t))))
      .child(h_flex().w_full().justify_center().child(this.glow ? this.glow.frame(card, t) : card));
  }

  // The / menu over the message box: the commands that match what's typed,
  // a window of them around the highlighted one.
  commandMenu(t) {
    const { rows, pickable, sel, nav } = this.slash();
    const KICON = { app: "settings", harness: "terminal", skill: "scroll", plugin: "plugin", mcp: "plug" };
    const icon = (name, on) => svg(`mods/ushi-naruse/icons/${name}.svg`).size(15).flex_none().text_color(on ? t.foreground : t.dim);
    const hover = (i) => (on, cx) => { if (on && this.menuSel !== i) { this.menuSel = i; cx.notify(); } };
    const shell = (id, i) => h_flex().id(id).px(10).py(6).gap(10).rounded(8).items_center().cursor_pointer()
      .bg(i === sel ? t.selected : t.popover).on_hover(hover(i)).on_mouse_down("left", (_e, cx) => cx.stop_propagation());
    const draw = (r, i) => {
      if (r.type === "header") return div().px(10).pt(6).pb(3).text_size(tsz(11)).font_semibold().text_color(t.dim).child(r.label);
      if (r.type === "sep") return div().h(1).mx(6).my(4).bg(t.border);
      if (r.type === "back") return h_flex().id("menu-back").px(8).py(5).gap(6).items_center().rounded(8).cursor_pointer().text_size(tsz(12)).font_semibold().text_color(t.muted)
        .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.menuSub = null; this.menuSel = 0; this.input.focus(); cx.notify(); })
        .child(svg("mods/ushi-naruse/icons/back.svg").size(14).text_color(t.dim)).child(r.label);
      const on = i === sel;
      if (r.type === "sub" || r.type === "action") return shell(`menu-${r.id}`, i).on_click((_e, cx) => { this.choose(r, cx); this.input.focus(); })
        .child(icon(r.icon, on)).child(div().flex_1().text_size(tsz(13)).child(r.label))
        .when(Boolean(r.detail), (el) => el.child(div().text_size(tsz(12)).text_color(t.dim).child(r.detail)))
        .when(r.type === "sub", (el) => el.child(svg("mods/ushi-naruse/icons/chevron.svg").size(13).text_color(t.dim)));
      if (r.type === "model") {
        const current = this.current().model;
        const here = r.m.id !== "default" && (r.m.id === current || r.m.resolved === current);
        return shell(`menu-m-${r.m.id}`, i).on_click((_e, cx) => this.choose(r, cx))
          .child(div().w(14).flex_none().text_color(t.accent).child(here ? "✓" : ""))
          .child(div().flex_none().text_size(tsz(13)).child(r.m.name))
          .child(div().flex_1().min_w(0).truncate().text_size(tsz(12)).text_color(t.muted).child(r.m.desc ?? ""));
      }
      if (r.type === "session") return shell(`menu-s-${r.s.id}`, i).on_click((_e, cx) => this.choose(r, cx))
        .child(div().flex_1().min_w(0).truncate().text_size(tsz(13)).child(r.s.title))
        .child(div().flex_none().text_size(tsz(12)).text_color(t.dim).child(r.s.when));
      if (r.type === "mode") {
        const now = this.current().mode;
        return shell(`menu-p-${r.mode.id}`, i).on_click((_e, cx) => this.choose(r, cx))
          .child(div().w(14).flex_none().text_color(t.accent).child(now === r.mode.id ? "✓" : ""))
          .child(div().flex_none().text_size(tsz(13)).child(r.mode.label))
          .child(div().flex_1().min_w(0).truncate().text_size(tsz(12)).text_color(t.muted).child(r.mode.desc));
      }
      const c = r.c;
      return shell(`cmd-${i}`, i).on_click((_e, cx) => this.choose(r, cx))
        .child(icon(KICON[c.kind] ?? "terminal", on))
        .child(h_flex().flex_none().max_w(nav ? 250 : Math.min(320, Math.max(160, this.width * 0.32))).gap(6).items_baseline().overflow_hidden()
          .child(div().flex_none().text_size(tsz(13)).font_medium().text_color(t.foreground).child(`/${c.label ?? c.name}`))
          .when(!nav && Boolean(c.hint), (el) => el.child(div().min_w(0).truncate().text_size(tsz(12)).text_color(t.dim).child(c.hint))))
        .child(div().flex_1().min_w(0).truncate().text_size(tsz(12.5)).text_color(on ? t.foreground : t.muted).child(c.desc))
        .when(!nav && c.aliases.length > 0, (el) => el.child(div().flex_none().text_size(tsz(11)).text_color(t.dim).child(c.aliases.map((a) => `/${a}`).join(" "))))
        .when(!nav && Boolean(c.picker) && !c.action, (el) => el.child(div().flex_none().text_size(tsz(11)).text_color(t.dim).child("picker")));
    };
    // Long lists show a window around the highlighted row.
    const MAX = 9;
    const idx = new Map(pickable.map((r, i) => [r, i]));
    const head = rows.filter((r) => r.type === "back");
    const body = rows.filter((r) => r.type !== "back");
    let shown = body;
    if (pickable.length > MAX + 1 && body.every((r) => idx.has(r))) {
      const start = Math.max(0, Math.min(sel - Math.floor(MAX / 2), body.length - MAX));
      shown = body.slice(start, start + MAX);
    }
    const empty = this.menuSub === "resume" && !pickable.length
      ? div().px(10).py(8).text_size(tsz(12.5)).text_color(t.muted).child(this.sessions ? "No earlier conversations in this folder." : "Looking for conversations…") : null;
    const card = v_flex().id("cmd-menu").p(6).gap(1).rounded(14).border_1().border_color(t.border).bg(t.popover).shadow_md()
      .when(nav && !this.menuSub, (el) => el.w(420)).when(!nav || Boolean(this.menuSub), (el) => el.w_full())
      .children([...head, ...shown].map((r) => draw(r, idx.get(r) ?? -1)))
      .when(Boolean(empty), (el) => el.child(empty))
      .when(!nav || Boolean(this.menuSub), (el) => el.child(h_flex().px(10).pt(6).pb(2).gap(12).text_size(tsz(11)).text_color(t.dim)
        .child(div().flex_1().child(pickable.length > MAX + 1 ? `${sel + 1} of ${pickable.length}` : ""))
        .child(nav ? "↑↓ choose · ← back · Enter pick · Esc close" : "↑↓ choose · Tab or Enter pick · Esc close")));
    return h_flex().w_full().max_w(COLUMN).child(card);
  }


  // The + button: the system's file picker.
  pickFiles(cx) {
    cx.spawn(async (cx) => {
      const paths = await pickFiles();
      if (paths === null) notify({ title: "No file picker", body: "Install zenity or kdialog, or drop files on the chat", level: "warning", timeout: 5000 });
      else if (paths.length) this.addFiles(paths, cx);
    });
  }

  render(cx) {
    SCALE = chatFont() / BASE_TEXT;
    // A text box lays its text out once: after a size change it kept the old size until
    // its value changed (picking a suggestion did). Setting the value again lays it out
    // anew; not during render.
    if (cx && this.lastScale !== undefined && this.lastScale !== SCALE) cx.timer.after(1, (cx) => { this.relayBoxes(); cx.notify(); });
    this.lastScale = SCALE;
    const t = theme();
    const term = this.term ? this.terminal() : null;
    (this.glow ??= new InputGlow()).update(term?.status === "working", cx); // ANIM-REDRAW:
    // ushi-naruse: herdr-mods asks to hide this chat's terminal (× on it): not in render.
    const hideReq = shared("ushi-naruse.hide");
    if (cx && hideReq?.terminal === this.term && hideReq.at > this.seenHide) {
      this.seenHide = hideReq.at;
      cx.timer.after(1, (cx) => { const mine = this.myPane(); if (mine && !this.termHidden(mine)) this.hideTerminal(mine, cx); });
    }
    if (term) this.keepAway();
    if (cx && term?.status === "blocked" && (!this.askLoop || Date.now() - this.askLoop.beat > 5000)) cx.timer.after(1, (cx) => this.askWatch(cx));
    // The live reply follows from the moment the agent works (check() alone would take
    // up to 2 s: a turn's first lines went unstreamed). A placeholder loop keeps this
    // from firing again before follow() starts.
    const working = term?.status === "working" ? agentKind(term) : null;
    if (cx && working && (!this.streamLoop || Date.now() - this.streamLoop.beat > 10000)) {
      this.streamLoop = { beat: Date.now() };
      cx.timer.after(1, (cx) => this.follow(working, cx));
    }
    // The 2-second check stopped too (see check): start it again.
    if (this.term && cx && Date.now() - (this.checked ?? 0) > 10000) {
      this.checked = Date.now();
      try { this.checkTimer?.cancel(); } catch {}
      this.checkTimer = cx.timer.every(2000, (cx) => this.check(cx));
    }
    this.publishHead(cx);
    if (this.draftId && this.input.value() !== this.savedDraft) saveDraft(this.draftId, (this.savedDraft = this.input.value()));
    if (this.viewing) return v_flex().id("root").size_full().relative().bg(t.background).text_color(t.foreground)
      .child(this.viewing.render(t, (cx) => this.showImage(null, cx)));
    if (!this.dialog && !this.term) {
      return v_flex().id("root").size_full().bg(t.background).items_center().justify_center().text_color(t.dim)
        .child(`No agent here. Press ${shortcut("N")} for a new chat.`);
    }
    return v_flex().id("root").size_full().bg(t.background).text_color(t.foreground).text_size(tsz(13))
      // ushi-naruse: the right-click menu's place, the root's size, Esc closes it (R14).
      .on_mouse_down("right", (ev) => { this.ctxAt = ev.local_position ?? null; if (this.ctx && ev.local_position) this.ctx.at = ev.local_position; if (this.ctx) this.ctx.fresh = false; })
      .on_size_change((size) => { this.rootSize = size; })
      .on_key_down((e, cx) => {
        if (this.ctx && e.key === "escape") { this.ctx = null; cx.notify(); }
        else if (this.keeping && e.key === "escape") { this.keeping = false; cx.notify(); cx.stop_propagation(); }
        else if (this.keeping && e.key === "enter") { this.keep(cx); cx.stop_propagation(); }
        else if (this.shells && e.key === "escape") { this.shells = false; cx.notify(); cx.stop_propagation(); }
      })
      .key_context("ChatRoot")
      .on_action("chat_search", (_e, cx) => (this.searching ? this.closeSearch(cx) : this.openSearch(cx)))
      .on_action("chat_side_toggle", (_e, cx) => { this.side.open = !this.side.open; (this.side.open ? this.sideInput : this.input).focus(); cx.notify(); })
      .on_drop((e, cx) => this.addFiles(e.paths, cx))
      .when(this.ended(term), (el) => el.child(v_flex().id("ended").flex_none().items_center().gap(8).py(10).border_b(1).border_color(t.border).bg(t.chrome)
        .child(div().text_color(t.muted).child("This agent's terminal has ended."))
        .child(div().id("close-chat").px(12).py(5).rounded(6).cursor_pointer().relative().text_color(ON_GRADIENT).child(gradFill(6)) // ANIM-REDRAW:
          .hover((s) => s.opacity(0.88)).on_click(() => this.closeChat()).child("Close chat"))))
      .when(!this.dialog, (el) => el.child(this.header(term, t))
        .child(h_flex().flex_1().min_h(0)
          .child(v_flex().flex_1().min_w(0).h_full().child(this.body(t))
            .when(Boolean(this.lastExport), (el) => el.child(this.exportBar(t)))
            .child(this.footer(term, t)))
          .when(this.side.open, (el) => el.child(this.sidePane(t)))))
      .when(this.dialog, (el) => el.child(this.newChat(t)).child(this.footer(term, t)))
      .when(Boolean(this.shells) && !this.dialog, (el) => el.child(this.shellsDialog(t)))
      .when(Boolean(this.keeping) && !this.dialog, (el) => el.child(this.keepDialog(t)))
      // Last, so it draws over the conversation (R14).
      .when(Boolean(this.ctx), (el) => { const m = this.renderMenu(t); return m ? el.child(m) : el; });
  }
}

