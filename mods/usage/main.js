import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, exec, home, shared, setShared } from "herdr";
import { FROM, TO, ACCENT_TEXT, at, fillBetween, gradRing, headerLine, bar } from "./c3-look.js"; // ANIM-REDRAW:

const NEAR = ["#E879F9", "#F59E0B"];
const OVER = ["#F59E0B", "#F43F5E"];
const WARN_TEXT = "#FFB547";

const RANGES = [7, 30, 90];
const RANGE_KEY = "usage.range";
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pct = (v) => `${Math.round(v)}%`;
const clock = (sec) => {
  const d = new Date(sec * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const when = (sec) => {
  const d = new Date(sec * 1000);
  const soon = sec * 1000 - Date.now() < 20 * 3600 * 1000 && d.getDate() === new Date().getDate();
  return soon ? clock(sec) : `${WEEKDAYS[d.getDay()]} ${clock(sec)}`;
};
const ago = (sec) => {
  const m = Math.max(0, Math.round((Date.now() / 1000 - sec) / 60));
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const money = (v) => (v >= 1000 ? `$${(v / 1000).toFixed(1)}k` : v >= 100 ? `$${v.toFixed(0)}` : `$${v.toFixed(2)}`);
const count = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${n}`);
const dayLabel = (d) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
const modelName = (m) => m.replace(/^claude-/, "").replace(/-(\d+)-(\d+)$/, " $1.$2").replace(/-(\d+)$/, " $1").replace(/^./, (c) => c.toUpperCase());

function isoDay(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function lastDays(n) {
  const out = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i--) out.push(isoDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)));
  return out;
}

export default class Usage extends View {
  init(_props, cx) {
    this.data = null;
    this.error = null;
    this.loading = false;
    this.hover = null;
    this.load(cx);
    cx.timer.every(60000, (cx) => this.load(cx));
    cx.timer.every(60000, (cx) => cx.notify());
  }

  load(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec(`${home()}/.local/bin/herdr-usage`, ["90"], { timeout: 600000 });
        if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || `exit ${r.code}`);
        this.data = JSON.parse(r.stdout);
        this.loadedAt = Date.now();
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.loading = false;
      cx.notify();
    });
  }

  range() {
    const r = Number(shared(RANGE_KEY));
    return RANGES.includes(r) ? r : 30;
  }

  summary() {
    const days = lastDays(this.range());
    const first = days[0];
    const rows = (this.data?.claude ?? []).filter((r) => r[0] >= first);
    const perDay = new Map(days.map((d) => [d, { cost: 0, tokens: 0, msgs: 0 }]));
    const models = new Map();
    const projects = new Map();
    let cost = 0, tokens = 0, cached = 0, input = 0, output = 0, msgs = 0;
    for (const [day, model, proj, c, i, c5, c1, rd, o, n] of rows) {
      const tok = i + c5 + c1 + rd + o;
      const p = perDay.get(day);
      if (p) { p.cost += c; p.tokens += tok; p.msgs += n; }
      models.set(model, (models.get(model) ?? 0) + c);
      projects.set(proj, (projects.get(proj) ?? 0) + c);
      cost += c; tokens += tok; cached += rd; input += i + c5 + c1 + rd; output += o; msgs += n;
    }
    const sessions = days.reduce((s, d) => s + (this.data?.sessions?.[d] ?? 0), 0);
    const codexRows = (this.data?.codex ?? []).filter((r) => r[0] >= first);
    const codexModels = new Map();
    for (const [, model, n] of codexRows) codexModels.set(model, (codexModels.get(model) ?? 0) + n);
    const sort = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]);
    return {
      days: days.map((d) => ({ day: d, ...perDay.get(d) })),
      cost, tokens, msgs, sessions, output,
      cacheShare: input ? cached / input : 0,
      today: perDay.get(days.at(-1))?.cost ?? 0,
      models: sort(models),
      projects: sort(projects),
      codex: sort(codexModels),
      codexTotal: codexRows.reduce((s, r) => s + r[2], 0),
    };
  }

  card(t, title, body, right = null) {
    return v_flex()
      .flex_1()
      .min_w(0)
      .p(16)
      .gap(12)
      .rounded(12)
      .border_1()
      .border_color(t.border)
      .bg(t.chrome)
      .child(h_flex().relative().pb(8).items_center().gap(8).child(headerLine()) // ANIM-REDRAW:
        .child(div().flex_1().text_size(13).font_semibold().text_color(t.foreground).child(title))
        .when(Boolean(right), (el) => el.child(right)))
      .child(body);
  }

  tile(t, label, value, note) {
    return v_flex()
      .flex_1()
      .min_w(0)
      .p(16)
      .gap(4)
      .rounded(12)
      .border_1()
      .border_color(t.border)
      .bg(t.chrome)
      .child(div().text_size(12).text_color(t.muted).child(label))
      .child(div().text_size(26).font_semibold().text_color(t.foreground).child(value))
      .child(div().text_size(12).text_color(t.dim).truncate().child(note));
  }

  rangePicker(t) {
    const on = this.range();
    return h_flex().p(2).gap(2).rounded(8).bg(t.chrome).border_1().border_color(t.border)
      .children(RANGES.map((r) => div()
        .id(`range-${r}`)
        .px(10)
        .py(3)
        .rounded(6)
        .text_size(12)
        .cursor_pointer()
        .text_color(r === on ? t.foreground : t.muted)
        .when(r === on, (el) => el.relative().bg(at(0.5, "1A")).child(gradRing(6, "80"))) // ANIM-REDRAW:
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { setShared(RANGE_KEY, r); this.hover = null; cx.notify(); })
        .child(`${r} days`)));
  }

  dailyChart(t, s) {
    const max = Math.max(...s.days.map((d) => d.cost), 0.01);
    const focus = s.days.find((d) => d.day === this.hover);
    const readout = focus
      ? `${dayLabel(focus.day)} · ${money(focus.cost)} · ${count(focus.tokens)} tokens · ${focus.msgs} replies`
      : `Peak ${money(max)} · hover a bar for the day`;
    const gap = s.days.length > 40 ? 1 : 2;
    const ticks = [0, Math.floor((s.days.length - 1) / 2), s.days.length - 1];
    const bars = h_flex()
      .id("usage-bars")
      .h(170)
      .items_end()
      .gap(gap)
      .border_b(1)
      .border_color(t.border)
      .on_hover((on, cx) => { if (!on) { this.hover = null; cx.notify(); } })
      .children(s.days.map((d, i) => div() // ANIM-REDRAW:
        .id(`bar-${d.day}`)
        .flex_1()
        .h_full()
        .flex()
        .flex_col()
        .justify_end()
        .cursor_pointer()
        .on_hover((on, cx) => { if (on && this.hover !== d.day) { this.hover = d.day; cx.notify(); } })
        .child(div()
          .w_full()
          .h(Math.max(d.cost > 0 ? 2 : 0, Math.round((d.cost / max) * 162)))
          .rounded_t(s.days.length > 40 ? 2 : 4)
          .bg(at(i / Math.max(1, s.days.length - 1), this.hover && this.hover !== d.day ? "66" : "FF"))))); // ANIM-REDRAW:
    const axis = h_flex().text_size(11).text_color(t.dim)
      .children(ticks.map((i, n) => div().flex_1().when(n === 1, (el) => el.text_center()).when(n === 2, (el) => el.text_right()).child(dayLabel(s.days[i].day))));
    return this.card(t, "Daily cost", v_flex().gap(6)
      .child(h_flex().text_size(11).text_color(t.dim).child(div().flex_1().child(money(max))).child(div().text_color(focus ? t.foreground : t.dim).child(readout)))
      .child(bars)
      .child(axis));
  }

  ranked(t, entries, format, total, label = (x) => x, limit = 6) {
    const top = entries.slice(0, limit);
    const rest = entries.slice(limit).reduce((s, e) => s + e[1], 0);
    const list = rest > 0 ? [...top, ["Other", rest]] : top;
    const max = Math.max(...list.map((e) => e[1]), 1e-9);
    if (!list.length) return div().text_size(12).text_color(t.dim).child("Nothing in this range.");
    return v_flex().gap(10).children(list.map(([name, v]) => v_flex().gap(4)
      .child(h_flex().gap(8).text_size(12)
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(name === "Other" ? name : label(name)))
        .child(div().text_color(t.muted).child(`${format(v)} · ${total ? Math.round((v / total) * 100) : 0}%`)))
      .child(div().h(6).w_full().rounded(3).bg(t.border)
        .child(div().relative().h_full().min_w(6).w(`${Math.max(1, (v / max) * 100)}%`).child(fillBetween(3, FROM, TO, 0.04)))))); // ANIM-REDRAW:
  }

  fillColor(t, used) {
    return used >= 90 ? OVER : used >= 75 ? NEAR : [FROM, TO]; // ANIM-REDRAW:
  }

  /** The used percentage's color: the accent, then amber and rose near the limit. */
  usedText(used) {
    return used >= 90 ? "#F43F5E" : used >= 75 ? WARN_TEXT : ACCENT_TEXT;
  }

  meter(t, used, typical) {
    return div().relative().h(8).w_full().rounded(4).bg(t.border)
      .when(used > 0, (el) => el.child(div().relative().h_full().min_w(8).w(`${Math.min(100, Math.max(1, used))}%`).child(fillBetween(4, ...this.fillColor(t, used), 0.04)))) // ANIM-REDRAW:
      .when(typical != null, (el) => el.child(div().absolute().top(-3).h(14).w(2).rounded(1).bg(t.foreground).left(`${Math.min(99.5, typical)}%`)));
  }

  note(t, text, tone = null) {
    return div().text_size(12).text_color(tone ?? t.muted).child(text);
  }

  limitBlock(t, label, w, kind) {
    const lines = [];
    if (w.typical_now != null) lines.push(this.note(t, kind === "five" ? `Usually ${pct(w.typical_now)} at this time of week` : `Typically ${pct(w.typical_now)} by now · ${w.weeks} weeks of history`));
    if (kind === "week") {
      const parts = [];
      if (w.projected_end != null) parts.push(`~${pct(w.projected_end)} on your usual pattern`);
      if (w.pace_end != null) parts.push(`~${pct(w.pace_end)} at the last 24h pace`);
      if (parts.length) lines.push(this.note(t, `At reset: ${parts.join(" · ")}`));
    } else if (w.rate_per_h != null) {
      lines.push(this.note(t, w.rate_per_h > 0 ? `Burning ~${w.rate_per_h.toFixed(1)}% an hour right now` : "Idle right now"));
    }
    const out = w.runout_at ?? w.pace_runout_at;
    if (out) lines.push(this.note(t, `⚠ Likely to run out ${when(out)}${w.runout_at ? "" : " at the current pace"}`, WARN_TEXT)); // ANIM-REDRAW:
    else if (w.used < 100 && (w.projected_end != null || w.rate_per_h != null)) lines.push(this.note(t, "✓ Not expected to run out before reset", "#6EE7B7")); // ANIM-REDRAW:
    return v_flex().gap(6)
      .child(h_flex().items_baseline().gap(8)
        .child(div().flex_1().text_size(13).text_color(t.foreground).child(label))
        .child(div().text_size(20).font_semibold().text_color(this.usedText(w.used)).child(pct(w.used))) // ANIM-REDRAW:
        .child(div().text_size(12).text_color(t.dim).child(w.resets_at ? `resets ${when(w.resets_at)}` : "no active window")))
      .child(this.meter(t, w.used, kind === "week" ? w.typical_now : null))
      .children(lines);
  }

  weekChart(t, w) {
    if (!w?.days) return null;
    const max = Math.max(...w.days.flatMap((d) => [d.this ?? 0, d.typical ?? 0]), 0.1);
    const label = (i) => WEEKDAYS[new Date((w.start + i * 86400) * 1000).getDay()];
    return v_flex().gap(6)
      .child(h_flex().gap(12).text_size(11).text_color(t.dim)
        .child(div().flex_1().child("Per day of this window"))
        .child(h_flex().gap(4).items_center().child(div().size(8).child(bar(135))).child("This week")) // ANIM-REDRAW:
        .child(h_flex().gap(4).items_center().child(div().size(8).rounded(2).bg(t.muted + "55")).child("Typical")))
      .child(h_flex().h(64).items_end().gap(8).border_b(1).border_color(t.border)
        .children(w.days.map((d, i) => h_flex().id(`wk-${i}`).flex_1().h_full().items_end().gap(2)
          .tooltip(`${label(i)}: ${d.this == null ? "—" : pct(d.this)} this week · typical ${d.typical == null ? "—" : pct(d.typical)}`)
          .child(div().flex_1().rounded_t(3).bg(at(i / Math.max(1, w.days.length - 1))).h(Math.round(((d.this ?? 0) / max) * 60))) // ANIM-REDRAW:
          .child(div().flex_1().rounded_t(3).bg(t.muted + "55").h(Math.round(((d.typical ?? 0) / max) * 60))))))
      .child(h_flex().gap(8).text_size(11).text_color(t.dim).children(w.days.map((_d, i) => div().flex_1().text_center().child(label(i)))));
  }

  providerCard(t, name, icon, data, missing, foot) {
    const head = h_flex().relative().pb(10).gap(8).items_center().child(headerLine()) // ANIM-REDRAW:
      .child(icon)
      .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child(name))
      .when(Boolean(data?.at), (el) => el.child(div().text_size(11).text_color(t.dim).child(`reported ${ago(data.at)}`)));
    const body = v_flex().gap(18);
    if (!data) body.child(this.note(t, missing, t.dim));
    else {
      if (data.five_hour) body.child(this.limitBlock(t, "5-hour limit", data.five_hour, "five"));
      if (data.seven_day) body.child(this.limitBlock(t, "Weekly limit", data.seven_day, "week")).child(this.weekChart(t, data.seven_day));
    }
    return v_flex().flex_1().min_w(0).p(18).gap(16).rounded(12).border_1().border_color(t.border).bg(t.chrome)
      .child(head).child(body).child(div().text_size(11).text_color(t.dim).child(foot));
  }

  limitsSection(t) {
    const l = this.data?.limits ?? {};
    return h_flex().gap(12).items_start()
      .child(this.providerCard(t, "Claude", image("icons/claude.svg").w(18).h(18), l.claude,
        "Waiting for Claude Code to report your limits. They appear after the next Claude reply.",
        "Current % comes from Claude Code. History and predictions are estimated from your token logs."))
      .child(this.providerCard(t, "Codex", svg("my-icons/codex.svg").size(18).text_color(t.foreground), l.codex,
        "No Codex limit reports found yet.",
        "From the limit reports in Codex's session logs."));
  }

  render() {
    const t = theme();
    const head = h_flex().items_center().gap(12).pb(4)
      .child(v_flex().flex_1().gap(2)
        .child(div().text_size(24).font_semibold().text_color(t.foreground).child("Usage"))
        .child(div().text_size(12).text_color(t.dim).child("Plan limits for Claude and Codex, then token activity priced at API list rates.")))
      .child(div().text_size(12).text_color(t.dim).child(this.loading ? "Updating…" : this.loadedAt ? `Updated ${Math.max(0, Math.round((Date.now() - this.loadedAt) / 60000))}m ago` : ""))
      .child(div().id("usage-refresh").px(10).py(4).rounded(6).border_1().border_color(t.border).text_size(12).text_color(t.muted)
        .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.load(cx)).child("Refresh"));
    const page = v_flex().w_full().max_w(1040).mx_auto().px(32).pt(24).pb(40).gap(16).child(head);
    if (!this.data) {
      return div().size_full().bg(t.background).child(page.child(div().py(24).text_size(13).text_color(this.error ? t.blocked : t.dim)
        .child(this.error ? `Couldn't read usage: ${this.error}` : "Reading Claude Code logs… the first scan takes a few seconds.")));
    }
    const s = this.summary();
    const r = this.range();
    return div()
      .id("usage-page")
      .size_full()
      .bg(t.background)
      .overflow_y_scroll()
      .child(page
        .child(this.limitsSection(t))
        .child(h_flex().relative().pt(16).pb(8).items_center().child(headerLine()).child(div().flex_1().text_size(16).font_semibold().text_color(t.foreground).child("Token activity")).child(this.rangePicker(t))) // ANIM-REDRAW:
        .child(h_flex().gap(12)
          .child(this.tile(t, `Cost · last ${r} days`, money(s.cost), `${money(s.cost / r)} a day on average`))
          .child(this.tile(t, "Today", money(s.today), `${count(s.days.at(-1)?.tokens ?? 0)} tokens`))
          .child(this.tile(t, "Tokens", count(s.tokens), `${Math.round(s.cacheShare * 100)}% of input read from cache`))
          .child(this.tile(t, "Sessions", `${s.sessions}`, `${count(s.msgs)} replies · ${count(s.output)} output tokens`)))
        .child(this.dailyChart(t, s))
        .child(h_flex().gap(12).items_start()
          .child(this.card(t, "By model", this.ranked(t, s.models, money, s.cost, modelName)))
          .child(this.card(t, "By project", this.ranked(t, s.projects, money, s.cost))))
        .child(this.card(t, "Codex", this.ranked(t, s.codex, (n) => `${count(n)} tokens`, s.codexTotal),
          div().text_size(12).text_color(t.dim).child(`${count(s.codexTotal)} tokens · no prices`))));
  }
}
