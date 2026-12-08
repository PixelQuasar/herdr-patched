// Markdown to HTML, for a chat printed to PDF (herdr-mods spec 026). The Markdown a
// chat holds: headings, paragraphs, emphasis, inline code, fenced code, lists (nested,
// ordered, tasks), quotes, tables, links, images and rules. Everything is escaped;
// raw HTML in the Markdown prints as text. Pure.

/** `s` with &, <, >, " escaped. */
export function escapeHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// A link's or picture's address: no javascript: (or other script) URLs.
function safeUrl(url) {
  const u = String(url ?? "").trim();
  return /^\s*(javascript|vbscript):/i.test(u) ? "#" : u;
}

/** Inline Markdown (code, pictures, links, bold, italic, strike) as HTML. */
export function inlineHtml(text) {
  const codes = [];
  // Code spans first: nothing inside them is Markdown.
  let s = String(text ?? "").replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_m, _t, code) => {
    codes.push(`<code>${escapeHtml(code.trim() === "" ? code : code.replace(/^ (.*) $/, "$1"))}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = escapeHtml(s);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_m, alt, url) => `<img alt="${alt}" src="${safeUrl(url)}">`);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_m, label, url) => `<a href="${safeUrl(url)}">${label}</a>`);
  s = s.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, (_m, url) => `<a href="${url}">${url}</a>`);
  // Emphasis looks at most SPAN characters ahead for its close: an opener with none
  // (Python's __init__, a glob's *) would otherwise scan the rest of the text, and
  // many of them in a long paragraph made this quadratic (an export stopped by the
  // app's script time limit, 2026-11-29).
  s = s.replace(/(\*\*|__)(?=\S)([\s\S]{0,300}?\S)\1/g, "<strong>$2</strong>");
  s = s.replace(/(^|[^\w*])\*(?=\S)([^*]{0,300}?\S)\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/(^|[^\w_])_(?=\S)([^_]{0,300}?\S)_(?![\w_])/g, "$1<em>$2</em>");
  s = s.replace(/~~(?=\S)([\s\S]{0,300}?\S)~~/g, "<del>$1</del>");
  s = s.replace(/ {2,}\n|\\\n/g, "<br>\n");
  return s.replace(/\u0000(\d+)\u0000/g, (_m, n) => codes[Number(n)]);
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const LIST = /^( *)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));

// A list starting at line `i`: its items (with their own nested blocks) as HTML, and
// the line after it.
function list(lines, i) {
  const first = LIST.exec(lines[i]);
  const indent = first[1].length, ordered = /\d/.test(first[2]);
  const items = [];
  while (i < lines.length) {
    const m = LIST.exec(lines[i]);
    if (!m || m[1].length !== indent || /\d/.test(m[2]) !== ordered) break;
    const body = [m[3]];
    // Where the item's text starts ("- " two columns in, "10. " four): its lines are
    // indented that far.
    const column = m[0].length - m[3].length;
    i++;
    // The item's own lines: indented under it, or a lazy continuation, or blank lines
    // inside it (followed by more of it).
    while (i < lines.length) {
      const l = lines[i];
      if (l.trim() === "") {
        const next = lines.slice(i + 1).find((x) => x.trim() !== "");
        if (next != null && next.search(/\S/) > indent) { body.push(""); i++; continue; }
        break;
      }
      const lm = LIST.exec(l);
      if (lm && lm[1].length <= indent) break;
      if (!lm && l.search(/\S/) <= indent && (HEADING.test(l) || FENCE.test(l) || RULE.test(l) || /^\s*>/.test(l))) break;
      body.push(l.slice(Math.min(l.search(/\S/), column)));
      i++;
    }
    items.push(body);
  }
  const start = ordered ? parseInt(first[2], 10) : 1;
  const html = items.map((body) => {
    const task = /^\[([ xX])\]\s+/.exec(body[0]);
    if (task) body[0] = body[0].slice(task[0].length);
    const tight = !body.includes("");
    let inner = blocks(body);
    if (tight) inner = inner.replace(/^<p>([\s\S]*?)<\/p>/, "$1");
    const box = task ? `<input type="checkbox" disabled${task[1] !== " " ? " checked" : ""}> ` : "";
    return `<li${task ? ' class="task"' : ""}>${box}${inner}</li>`;
  }).join("\n");
  const tag = ordered ? "ol" : "ul";
  return [`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>\n${html}\n</${tag}>`, i];
}

// Block Markdown (an array of lines) as HTML.
function blocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") { i++; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
      const code = [];
      i++;
      while (i < lines.length && !close.test(lines[i])) code.push(lines[i++]);
      i++;
      const lang = fence[2] ? ` class="language-${escapeHtml(fence[2].toLowerCase())}"` : "";
      out.push(`<pre><code${lang}>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    const h = HEADING.exec(line);
    if (h) { out.push(`<h${h[1].length}>${inlineHtml(h[2])}</h${h[1].length}>`); i++; continue; }
    if (RULE.test(line)) { out.push("<hr>"); i++; continue; }
    if (/^ {0,3}>/.test(line)) {
      const quoted = [];
      while (i < lines.length && lines[i].trim() !== "" && (/^ {0,3}>/.test(lines[i]) || quoted.length)) {
        if (!/^ {0,3}>/.test(lines[i]) && (LIST.test(lines[i]) || FENCE.test(lines[i]) || HEADING.test(lines[i]))) break;
        quoted.push(lines[i].replace(/^ {0,3}> ?/, ""));
        i++;
      }
      out.push(`<blockquote>\n${blocks(quoted)}\n</blockquote>`);
      continue;
    }
    if (LIST.test(line)) { const [html, next] = list(lines, i); out.push(html); i = next; continue; }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const head = cells(line);
      const aligns = cells(lines[i + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : null));
      const al = (k) => (aligns[k] ? ` style="text-align:${aligns[k]}"` : "");
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) rows.push(cells(lines[i++]));
      out.push(`<table>\n<thead><tr>${head.map((c, k) => `<th${al(k)}>${inlineHtml(c)}</th>`).join("")}</tr></thead>\n`
        + `<tbody>\n${rows.map((r) => `<tr>${head.map((_c, k) => `<td${al(k)}>${inlineHtml(r[k] ?? "")}</td>`).join("")}</tr>`).join("\n")}\n</tbody>\n</table>`);
      continue;
    }
    // A paragraph: up to a blank line or the start of another block.
    const para = [];
    while (i < lines.length && lines[i].trim() !== "" && !FENCE.test(lines[i]) && !HEADING.test(lines[i])
      && !RULE.test(lines[i]) && !/^ {0,3}>/.test(lines[i]) && !(para.length && LIST.test(lines[i]))) {
      para.push(lines[i].replace(/^ +/, ""));
      i++;
    }
    if (!para.length) { para.push(line); i++; }
    out.push(`<p>${inlineHtml(para.join("\n"))}</p>`);
  }
  return out.join("\n");
}

/** Markdown as HTML (no surrounding document). */
export function markdownToHtml(md) {
  return blocks(String(md ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"));
}
