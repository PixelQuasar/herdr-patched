// What an agent is doing right now, read off its terminal: the reply it's
// writing, or the command or tool it's running and its output so far. The
// terminal draws both as they happen; the log only gets them once done.

// Claude Code: a reply is a "⏺ " line and the lines indented under it. One
// whose first words name a tool ("⏺ Bash(…)") is a tool call, its output
// under "⎿"; a "! " line is a shell command typed into it. Codex: the same
// with "• ", its tool lines naming what it does, output under "└".
const CLAUDE = { mark: "⏺ ", prompt: /^❯ \S/, run: /^! \S/, tool: /^⏺ [\w.:-]+\(|^⏺ [\w .:-]+ \(MCP\)\(/ };
// Tools Claude Code names in a call's first line. Any other "name(" first line is a
// call only if the call ends there ("⏺ parsePrompt() returns…" is a reply).
const TOOLS = /^⏺ (Bash|Read|Write|Edit|Update|MultiEdit|Glob|Grep|Search|List|LS|WebFetch|Fetch|WebSearch|Web Search|Task|Agent|Explore|Plan|TodoWrite|NotebookEdit|Skill|ToolSearch|Monitor|BashOutput|KillShell)\(|^⏺ [\w .:-]+ \(MCP\)\(/;
const CODEX = { mark: "• ", prompt: /^› \S/, run: /^\$ \S/, tool: /^• (Running|Ran|Explored|Exploring|Edited|Editing|Read|Reading|Searched|Searching|Called|Calling|Updated Plan|Added|Deleted|Listed|Viewed|Applied|Proposed)\b/ };
// Codex's status line: Working/Waiting/Interrupted, or any header it gives the work
// with its timer and key ("• Inspecting the repository (12s • esc to interrupt)",
// spec 032 R3).
const STATUS = /^• (Working|Waiting|Interrupted)\b|^• .*\([^()]*esc to interrupt\)/;
// Codex (spec 030 R7): a verb in the present tense is a tool at work; in the past
// tense ("• Added gamma to notes.txt…" can be a reply) only with its output under it
// ("└", "│") or a change count ("(+1 -0)").
const CODEX_NOW = /^• (Running|Exploring|Editing|Reading|Searching|Calling)\b/;
const OUT_LINE = /^\s*[└│]/;
function codexTool(head, body) {
  if (CODEX_NOW.test(head)) return true;
  if (!CODEX.tool.test(head)) return false;
  if (/\(\+\d+ -\d+\)\s*$/.test(head)) return true;
  const stop = body.findIndex((l) => !l.trim());
  return body.slice(0, stop < 0 ? body.length : stop).some((l) => OUT_LINE.test(l));
}

// A Codex tool cell's own lines (spec 030 R4): its head wrapped, then its output
// ("└", "│" and the deeper lines under them). A blank line, or a line back at two
// columns (a question Codex draws under it), ends it.
function codexBody(body) {
  let out = false, n = 0;
  for (; n < body.length; n++) {
    const l = body[n];
    if (!l.trim()) break;
    if (OUT_LINE.test(l)) { out = true; continue; }
    const depth = l.length - l.trimStart().length;
    if (out ? depth <= 2 : depth < 2) break;
  }
  return body.slice(0, n);
}
// The full-screen view's one-line summaries of tool calls ("Running 1 shell
// command…", "Ran 2 shell commands", "Searched for 1 pattern, read 3 files"): a
// command running, not text. Only that exact form: a verb, a count, a noun, more of
// the same after commas, an ellipsis or a key hint, nothing else ("…updated both
// files." is a reply).
const VERB = "Running|Ran|Reading|Read|Searching|Searched|Listing|Listed|Writing|Wrote|Editing|Edited|Updating|Updated|Fetching|Fetched|Calling|Called|Creating|Created|Stopping|Stopped";
const NOUN = "commands?|files?|patterns?|director(?:y|ies)|tools?|agents?|pages?|tasks?|searches|times|lines?";
const ITEM = `(?:${VERB})(?: for| [\\w.-]+)? \\d+ (?:[\\w.-]+ )?(?:${NOUN})`;
const SUMMARY = new RegExp(`^${ITEM}(?:, ${ITEM})*(?:…|\\.\\.\\.)?(?: \\((?:ctrl|esc)[^)]*\\))?$|^\\d+ tool calls?(?:…)?$`, "i");

// A call's first line, with the lines it wraps onto (up to its output or a blank).
function isTool(k, head, body) {
  if (k === CODEX) return codexTool(head, body);
  if (k !== CLAUDE) return k.tool.test(head);
  if (TOOLS.test(head)) return true;
  if (!k.tool.test(head)) return false;
  const stop = body.findIndex((l) => !l.trim() || /^\s*[⎿└]/.test(l));
  const call = [head, ...body.slice(0, stop < 0 ? body.length : stop)].join(" ")
    .replace(/\s+·\s+\d+[hms](?: \d+[ms])*$/, "").trim();
  return /\)$/.test(call);
}

// ushi-naruse: Claude Code's notices above its message box ("Update available! Run:
// brew upgrade claude-code") are pushed to the right; a reply is indented 2 columns.
const NOTICE = /^\s{20,}\S|^\s*(Update available!|Auto-update|✓ Update installed|Auto-updat)/;

/** The screen's lines above Claude Code's notices that sit over its message box. */
function beforeNotices(lines, end) {
  let e = end;
  while (e > 0 && (!lines[e - 1].trim() || NOTICE.test(lines[e - 1]))) e--;
  // Only the notices go: blank lines between text and the box stay out of it anyway.
  return lines.slice(e, end).some((l) => l.trim()) ? e : end;
}

// { kind: "text", text } | { kind: "run", title, out: [lines], time } | null
export function live(screen, kind) {
  const k = kind === "codex" ? CODEX : CLAUDE;
  const lines = (screen ?? "").split("\n").filter((l) => !l.startsWith("[hc]"));
  // The message box at the bottom: its rule line (Claude) or its prompt (Codex).
  let end = lines.length;
  if (kind === "codex") { for (let i = lines.length - 1; i >= 0; i--) if (/^› /.test(lines[i])) { end = i; break; } }
  else for (let i = lines.length - 1; i > 0; i--) if (/^─{10,}/.test(lines[i]) && /^❯/.test(lines[i + 1] ?? "")) { end = i; break; }
  if (kind !== "codex") end = beforeNotices(lines, end);
  // This turn: after the last message sent.
  let from = 0;
  for (let i = end - 1; i >= 0; i--) if (k.prompt.test(lines[i])) { from = i + 1; break; }
  // The last block in it: a reply, a tool call or a shell command.
  let at = -1;
  for (let i = end - 1; i >= from; i--) {
    const l = lines[i];
    if (l.startsWith(k.mark) && !STATUS.test(l)) { at = i; break; }
    if (k.run.test(l)) { at = i; break; }
  }
  // ushi-naruse: no block start on screen and no prompt either (the turn's start has
  // scrolled off; Claude Code keeps no scrollback): the indented lines are the rest of
  // a reply, returned as a continuation for the chat to join to what it had.
  if (at < 0) return from === 0 ? continuation(lines.slice(0, end)) : null;
  const head = lines[at];
  let body = [];
  for (let i = at + 1; i < end; i++) {
    const l = lines[i];
    if ((l && !l.startsWith(" ")) || /^\s*Worked for \d/.test(l)) break;
    body.push(l);
  }
  if (k === CODEX && codexTool(head, body)) body = codexBody(body);
  const depth = (l) => l.length - l.trimStart().length;
  const isOut = (l) => /^\s*[⎿└]/.test(l);
  // A tool shown inside the block, as the full-screen view draws them: a line
  // with its output under "⎿". The last one counts, unless text follows it.
  let g = -1;
  for (let j = body.length - 1; j >= 0; j--) if (isOut(body[j])) { g = j; break; }
  if (g >= 0) {
    while (g > 0 && isOut(body[g - 1])) g--;
    let last = g;
    // Its output: "⎿" lines and the lines indented under them, across blank lines
    // (output can have them); text written after the tool is back at the reply's depth.
    const under = (l) => isOut(l) || (l.trim() && depth(l) > depth(body[g]));
    for (let j = last + 1; j < body.length; j++) {
      if (!body[j].trim()) continue;
      if (!under(body[j])) break;
      last = j;
    }
    const after = body.slice(last + 1);
    const said = after.filter((l) => l.trim());
    if (said.length && said.every((l) => SUMMARY.test(l.trim()))) return runOf(said[said.length - 1].trim(), []);
    if (said.length) {
      // Text written after the tool: that's what's new.
      return textOf(after.map((l) => l.slice(2)));
    } else {
      let h = g - 1;
      while (h >= 0 && !body[h].trim()) h--;
      const title = h >= 0 ? body[h].trim() : k.run.test(head) ? `$ ${head.slice(2)}` : head.slice(k.mark.length);
      return runOf(title, body.slice(g, last + 1));
    }
  }
  if (k.run.test(head) || isTool(k, head, body)) return runOf(k.run.test(head) ? `$ ${head.slice(2)}` : head.slice(k.mark.length), body);
  // A summary line last in a text block: the tool it's running now.
  const lastLine = [...body].reverse().find((l) => l.trim());
  if (lastLine && SUMMARY.test(lastLine.trim())) return runOf(lastLine.trim(), []);
  // A block that is only summaries ("⏺ Running 1 shell command…"): a command.
  const said = [head.slice(k.mark.length), ...body].map((l) => l.trim()).filter(Boolean);
  if (said.length && said.every((l) => SUMMARY.test(l))) return runOf(said[said.length - 1], []);
  // ushi-naruse: with its terminal lines, to join a continuation to.
  const raw = [head.slice(k.mark.length), ...body.map((l) => l.slice(2))];
  const t = textOf(raw);
  return t ? { ...t, raw } : null;
}

// ushi-naruse: the body of a reply whose start is off screen. Its lines are indented
// two spaces; status lines at the bottom (a spinner, "Worked for …") are dropped.
function continuation(block) {
  let e = block.length;
  while (e > 0 && (!block[e - 1].trim() || !block[e - 1].startsWith(" "))) e--;
  const body = block.slice(0, e);
  if (!body.some((l) => l.trim())) return null;
  if (body.some((l) => (l.trim() && !l.startsWith("  ")) || /^\s*[⎿└]/.test(l))) return null;
  const raw = body.map((l) => l.slice(2));
  const t = textOf(raw);
  return t ? { ...t, raw, continued: true } : null;
}

/** ushi-naruse: a reply's text from its terminal lines (see live()). */
export const textFromRaw = (raw) => textOf(raw)?.text ?? null;

// A reply: wrapped lines back into paragraphs; blank lines, lists and code stay.
function textOf(block) {
  const out = [];
  for (const l of block) {
    const prev = out[out.length - 1];
    const starts = /^\s*([-*•]|\d+[.)]|#|>|```|\|)/.test(l);
    if (prev && prev.trim() && l.trim() && !starts && !/^\s{2,}/.test(l)) out[out.length - 1] = `${prev} ${l.trim()}`;
    else out.push(l);
  }
  const text = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return text ? { kind: "text", text } : null;
}

// A running tool: its title (its elapsed time split off) and its output lines.
function runOf(title, body) {
  let time = null;
  const tm = /\s+·\s+(\d+[hms](?: \d+[ms])*)$/.exec(title);
  if (tm) { time = tm[1]; title = title.slice(0, tm.index); }
  // Output lines wrap under where the first one's text starts.
  const first = body.find((l) => /^\s*[⎿└]/.test(l)) ?? "";
  const col = first.length - first.replace(/^\s*[⎿└]\s*/, "").length;
  const out = [];
  for (const l of body) {
    const t = (/^\s*[⎿└]/.test(l) ? l.replace(/^\s*[⎿└]\s*/, "") : l.slice(Math.min(col, l.length - l.trimStart().length))).trimEnd();
    if (/^\(ctrl\+\w+ to .*\)$|^\(esc to .*\)$/i.test(t.trim())) continue;
    const m = /^\((\d+[hms](?: \d+[ms])*)\)$/.exec(t.trim());
    if (m) { time = m[1]; continue; }
    out.push(t);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  const indent = Math.min(...out.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length), 99);
  if (indent < 99) for (let i = 0; i < out.length; i++) out[i] = out[i].slice(indent);
  return { kind: "run", title: title.trim(), out, time };
}

export const streaming = (screen, kind) => {
  const x = live(screen, kind);
  return x?.kind === "text" ? x.text : null;
};

// A reply as letters and digits only, lower case: the screen's rendering of a reply and
// the log's Markdown compare equal (link targets and URLs dropped, as the screen may
// show either; tables, marks and wrapping gone).
export const flat = (s) => String(s ?? "").replace(/\]\([^)\s]*\)/g, "]").replace(/https?:\/\/\S+/g, "")
  .replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();

// Claude Code's spinner word while it works, off its status line above the message
// box ("✢ Galloping… (49s · ↓ 3.3k tokens)"): "Galloping", or null. Its spinnerVerbs
// setting picks the words.
export function spinnerVerb(screen) {
  const lines = String(screen ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^[·✢✳✶✻✽*] (\p{L}[\p{L}\p{N}'’ -]{0,40}?)… \(/u.exec(lines[i]);
    if (m) return m[1];
  }
  return null;
}

// Whether the running card read off the screen (live() "run": its title, its output)
// shows this logged tool call: the call's description, command, path or the like is on
// the card. Paths compare by their last two parts (the screen shows them relative).
export function runMatches(run, item) {
  if (!run || !item) return false;
  const seen = flat([run.title, ...(run.out ?? []).slice(0, 2)].join(" "));
  const i = item.input ?? {};
  return [item.summary, i.description, i.command, i.file_path, i.path, i.pattern, i.url, i.query]
    .filter((x) => typeof x === "string" && x.trim())
    .map((x) => { const line = x.split("\n")[0]; return flat(/^[~/]|^[A-Za-z]:[\\/]/.test(line) ? line.split(/[\\/]/).slice(-2).join("/") : line).slice(0, 60); })
    .some((c) => c.length >= 6 && seen.includes(c));
}
