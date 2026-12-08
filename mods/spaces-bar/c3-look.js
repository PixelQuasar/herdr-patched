// ANIM-REDRAW: the C3 "Orchid → ice" look: gradient fills, rings and lines drawn with
// paint_path (div().bg takes one color). Same file in each mod using it.
import { div, PathBuilder, Background } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";

export const FROM = "#E879F9";
export const TO = "#60A5FA";
/** Text in the accent color, readable on the dark panels. */
export const ACCENT_TEXT = "#F0ABFC";
/** Text on a gradient fill. */
export const ON_GRADIENT = "#1A1030";
/** How the shown space and tab are marked: "glow" from the edge or a 2 px "line". */
export const ACTIVE_LOOK = "glow";
/** The shown space's and tab's background: a step lighter than the bar. */
export const ACTIVE_BASE = ACTIVE_LOOK === "glow" ? "#FFFFFF0A" : "#FFFFFF12";
/** The user's message bubble in the chat: "edge", "muted", "indigo" or "glass". */
export const USER_BUBBLE = "glass";

const MUTED = ["#3A2448", "#1C2B48"];
const INDIGO = "#1E1B3A";
const GLASS = "#FFFFFF0A";
const CAP = 0.08;

const mix = (a, b, k) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - k) + parseInt(b.slice(i, i + 2), 16) * k).toString(16).padStart(2, "0")).join("");

/** The gradient's color at `k` (0..1), with a hex alpha pair. */
export const at = (k, alpha = "FF") => mix(FROM, TO, k) + alpha;

const rect = () => PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
const paint = (path, from, to, angle = 90) => window.paint_path(path, Background.linear_gradient(angle, from, to));

const quarter = (k, r) => ({
  tl: () => PathBuilder.fill().move_to(r, 0).arc_to(r, r, 0, false, false, 0, r).line_to(r, r).close(),
  tr: () => PathBuilder.fill().move_to(0, 0).arc_to(r, r, 0, false, true, r, r).line_to(0, r).close(),
  bl: () => PathBuilder.fill().move_to(0, 0).arc_to(r, r, 0, false, false, r, r).line_to(r, 0).close(),
  br: () => PathBuilder.fill().move_to(r, 0).arc_to(r, r, 0, false, true, 0, r).line_to(0, 0).close(),
}[k]().build());

const arc = (k, r, w) => {
  const c = r - w / 2;
  return {
    tl: () => PathBuilder.stroke(w).move_to(r, w / 2).arc_to(c, c, 0, false, false, w / 2, r),
    tr: () => PathBuilder.stroke(w).move_to(0, w / 2).arc_to(c, c, 0, false, true, r - w / 2, r),
    bl: () => PathBuilder.stroke(w).move_to(w / 2, 0).arc_to(c, c, 0, false, false, r, r - w / 2),
    br: () => PathBuilder.stroke(w).move_to(r - w / 2, 0).arc_to(c, c, 0, false, true, 0, r - w / 2),
  }[k]().build();
};

/** A left-to-right gradient `a` → `b` filling its parent, corners `r`; any height. Put it first among the children. */
export function fillBetween(r, a, b, cap = CAP) {
  const a1 = mix(a.slice(0, 7), b.slice(0, 7), cap) + (a.slice(7) || "");
  const b1 = mix(a.slice(0, 7), b.slice(0, 7), 1 - cap) + (b.slice(7) || "");
  const side = (top, mid, bottom) => v_flex().flex_none().w(r).h_full().child(top.flex_none().size(r)).child(mid.flex_1().w(r)).child(bottom.flex_none().size(r));
  const corner = (k, from, to) => paint(quarter(k, r), from, to);
  return h_flex().absolute().top(0).left(0).size_full()
    .child(side(corner("tl", a, a1), paint(rect(), a, a1), corner("bl", a, a1)))
    .child(div().flex_1().h_full().child(paint(rect(), a1, b1).size_full()))
    .child(side(corner("tr", b1, b), paint(rect(), b1, b), corner("br", b1, b)));
}

/** The palette's gradient filling its parent, corners `r`. */
export const gradFill = (r, alpha = "FF", cap = CAP) => fillBetween(r, at(0, alpha), at(1, alpha), cap);

/** A `w` px gradient ring on its parent's edge, corners `r`; any size. Put it last among the children. */
export function gradRing(r, alpha = "FF", w = 1, outset = 0) {
  const a = at(0, alpha), a1 = at(CAP, alpha), b1 = at(1 - CAP, alpha), b = at(1, alpha);
  const corner = (k, from, to) => paint(arc(k, r, w), from, to).absolute().size(r);
  const edge = (from, to) => paint(rect(), from, to).absolute();
  return div().absolute().top(-outset).bottom(-outset).left(-outset).right(-outset)
    .child(corner("tl", a, a1).top(0).left(0)).child(corner("tr", b1, b).top(0).right(0))
    .child(corner("bl", a, a1).bottom(0).left(0)).child(corner("br", b1, b).bottom(0).right(0))
    .child(edge(a1, b1).top(0).left(r).right(r).h(w)).child(edge(a1, b1).bottom(0).left(r).right(r).h(w))
    .child(div().absolute().left(0).top(r).bottom(r).w(w).bg(a)).child(div().absolute().right(0).top(r).bottom(r).w(w).bg(b));
}

/** A straight gradient filling its box; `fade` runs it out to transparent. */
export function bar(angle = 90, alpha = "FF", fade = false) {
  return paint(rect(), at(0, alpha), fade ? at(1, "00") : at(1, alpha)).size_full();
}

/** The 2 px line marking the shown space (bottom) or tab (top); `color` replaces the gradient. */
export function activeLine(edge, inset, color) {
  if (ACTIVE_LOOK === "glow") return activeGlow(edge, color);
  const line = div().absolute().left(inset).right(inset).h(2);
  return (edge === "top" ? line.top(0) : line.bottom(0)).child(color ? div().size_full().bg(color) : bar());
}

/** A soft 16 px glow rising from the shown space's bottom or tab's top edge; `color` replaces the palette's middle. */
function activeGlow(edge, color) {
  const c = color ? color.slice(0, 7) : at(0.5, "").slice(0, 7);
  const glow = div().absolute().left(0).right(0).h(16);
  return (edge === "top" ? glow.top(0) : glow.bottom(0))
    .child(paint(rect(), c + "40", c + "00", edge === "top" ? 180 : 0).size_full());
}

/** Marks the selected row: a tint, a faint gradient ring (corners `r`) and a 2 px gradient edge on the left. */
export const selectedRow = (el, r = 8) => el.relative().bg(at(0.5, "1A"))
  .child(div().absolute().left(0).top(6).bottom(6).w(2).child(bar(180))).child(gradRing(r, "59"));

/** A 1 px gradient line under a section header, fading out to the right. */
export const headerLine = (inset = 0) => div().absolute().left(inset).right(inset).bottom(2).h(1).child(bar(90, "99", true));

/** The user's chat bubble: its background and what to draw under and over its content. */
export function userBubble(r, t, kind = USER_BUBBLE) {
  switch (kind) {
    case "edge": return { bg: t.raised, under: div().absolute().left(0).top(10).bottom(10).w(2).child(bar(180)), over: null };
    case "indigo": return { bg: INDIGO, under: div().absolute().top(0).left(r).right(r).h(1).child(bar(90, "80")), over: null };
    case "glass": return { bg: GLASS, under: null, over: gradRing(r, "B3") };
    default: return { bg: "#00000000", under: fillBetween(r, MUTED[0], MUTED[1], 0.15), over: null };
  }
}
