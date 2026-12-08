// ANIM-REDRAW: gradient marks for done, needs-you and idle, in the style of the working
// "black hole": a teal dot with a strong glow, an amber-to-rose "!", a dim grey-violet
// dot. Two one-color layers each (status-v1-*.svg beside this file), still: no frames.
// needsFill paints a pill or bubble amber to rose: a gradient between two rounded caps,
// as an element's own background can only be one color and clips square.
// The glow spills AURA px past the mark's box without changing its layout size. The
// file names carry a version: a running window keeps an svg it has drawn by path, so
// new art needs a new name. Same file in each mod using it.
import { div, svg, PathBuilder, Background } from "gpui-kit";
import { h_flex } from "gpui-base";

const MARKS = "mods/spaces-status/status-v1";
const COLORS = {
  done: ["#0EA5A4", "#6EE7B7"],
  blocked: ["#F59E0B", "#F43F5E"],
  idle: ["#64748B", "#94A3B8"],
};
const AURA = 4;

/** Text in the needs-you color. */
export const NEEDS_TEXT = "#FFB547";

/** The mark for `status` (done, blocked, idle), `size` px square; null for others. */
export function statusMark(status, size = 12) {
  const colors = COLORS[status];
  if (!colors) return null;
  const layer = (name, color) => svg(`${MARKS}-${status}-${name}.svg`).absolute().top(0).left(0).size(size + 2 * AURA).text_color(color);
  const glow = div().absolute().top(-AURA).left(-AURA).size(size + 2 * AURA).child(layer("base", colors[0])).child(layer("hi", colors[1]));
  return div().flex_none().relative().size(size).child(glow);
}

const rect = () => PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
const cap = (r, h, left) => (left
  ? PathBuilder.fill().move_to(r, 0).arc_to(r, r, 0, false, false, 0, r).line_to(0, h - r).arc_to(r, r, 0, false, false, r, h).close()
  : PathBuilder.fill().move_to(0, 0).arc_to(r, r, 0, false, true, r, r).line_to(r, h - r).arc_to(r, r, 0, false, true, 0, h).close()).build();

const mix = (a, b, k) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - k) + parseInt(b.slice(i, i + 2), 16) * k).toString(16).padStart(2, "0")).join("");

/** An amber-to-rose fill for a needs-you pill `h` px high with corners `r` px, laid under its parent's content; `alpha` is a hex pair, `capShare` how much of the gradient each cap takes (0.5 for a round bubble). */
export function needsFill(h, r, alpha = "3D", capShare = 0.15) {
  const [from, to] = COLORS.blocked;
  const at = (k) => mix(from, to, k) + alpha;
  const paint = (path, a, b) => window.paint_path(path, Background.linear_gradient(90, at(a), at(b)));
  const end = (left) => (left ? paint(cap(r, h, true), 0, capShare) : paint(cap(r, h, false), 1 - capShare, 1)).flex_none().w(r).h(h);
  const middle = div().flex_1().h(h).child(paint(rect(), capShare, 1 - capShare).size_full());
  return h_flex().absolute().top(0).left(0).w_full().h(h).child(end(true)).child(middle).child(end(false));
}
