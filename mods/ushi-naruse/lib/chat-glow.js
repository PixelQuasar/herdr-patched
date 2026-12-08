// ANIM-REDRAW: a gradient turning around the message box while the agent works.
// The window's scene turns it (svg spin): a step is a present, never a render. It
// fades in and out over FADE ms, the only renders it costs, and is gone at rest.
// Shared "ushi-naruse.glow": "working" (default) or "off"; palette: Chat: input glow.
import { div, svg, PathBuilder, Background } from "gpui-kit";
import { v_flex } from "gpui-base";
import { shared, setShared } from "herdr";

const KEY = "ushi-naruse.glow";
const ICONS = "mods/ushi-naruse/icons/glow";
const COLORS = ["#60A5FA", "#A78BFA", "#E879F9", "#F0377A"];
// Corner radius, glow width and its bright line, as icons/glow/corner-w<WIDTH>s-*.svg are
// drawn (the width in the name: a running window keeps an svg it has drawn by path).
export const GLOW_RADIUS = 18;
const WIDTH = 5;
const LINE = 0.5;
const OPACITY = 1;
const HALO = 0.5;
const LAYER = 128;
const REACH = 3200;
const TURN = 6000;
const FPS = 10;
const IDLE_TURN = 40000;
const IDLE_FPS = 4;
const IDLE_OPACITY = 0.7;
const FADE = 400;

const enabled = () => shared(KEY) !== "off";

/** Turns the glow off or back on. */
export const toggleGlow = () => setShared(KEY, enabled() ? "off" : "working");

// Hosts without spin(ms, { scale, fps }) would draw a 128 px square, not a ring.
let hostTurnsScaled;
const supported = () => (hostTurnsScaled ??= svg(`${ICONS}/layer-0.svg`).spin.length >= 2);

const rect = () => PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();

export class InputGlow {
  constructor() {
    this.want = false;
    this.shown = false;
    this.lit = false;
  }

  /** Follows the agent's status: turns fast and bright while it works, slowly and dimmer at rest. */
  update(working, cx) {
    const want = enabled() && supported();
    this.fast = Boolean(working);
    if (!cx || want === this.want) return;
    this.want = want;
    if (want) {
      this.shown = true;
      cx.timer.after(16, (cx) => { if (this.want) { this.lit = true; cx.notify(); } });
    } else {
      this.lit = false;
      cx.timer.after(FADE + 50, (cx) => { if (!this.want) { this.shown = false; cx.notify(); } });
    }
  }

  /** The message box's border while the glow is drawn (it rings the box instead). */
  border(t) {
    return this.shown ? t.background : null;
  }

  /** The message box over its glow; the box alone at rest. */
  frame(card, t) {
    if (!this.shown) return card;
    const bg = t.background.slice(0, 7);
    const S = GLOW_RADIUS + WIDTH;
    const fade = (angle) => window.paint_path(rect(), Background.linear_gradient(angle,
      Background.stop(bg, 0), Background.stop(`${bg}00`, (WIDTH - LINE) / WIDTH))).absolute().top(0).left(0).size_full();
    const dim = () => div().absolute().bg(bg).opacity(1 - HALO);
    const corner = (k) => svg(`${ICONS}/corner-w${WIDTH}s-${k}.svg`).absolute().size(S).text_color(bg);
    const around = () => div().absolute().top(-WIDTH).bottom(-WIDTH).left(-WIDTH).right(-WIDTH);
    const layers = COLORS.map((c, n) => svg(`${ICONS}/layer-${n}.svg`).absolute().top(0).left(0).size(LAYER)
      .text_color(c).spin(this.fast ? TURN : IDLE_TURN, { scale: REACH / LAYER, fps: this.fast ? FPS : IDLE_FPS }));
    const band = around().overflow_hidden().flex().items_center().justify_center()
      .child(div().id("input-glow").flex_none().relative().size(LAYER).opacity(this.lit ? (this.fast ? OPACITY : IDLE_OPACITY) : 0)
        .transition("opacity", { duration: FADE, easing: "ease-in-out" }).children(layers))
      .child(div().absolute().top(0).left(S).right(S).h(WIDTH).child(fade(180)).child(dim().top(0).left(0).right(0).h(WIDTH - LINE)))
      .child(div().absolute().bottom(0).left(S).right(S).h(WIDTH).child(fade(0)).child(dim().bottom(0).left(0).right(0).h(WIDTH - LINE)))
      .child(div().absolute().left(0).top(S).bottom(S).w(WIDTH).child(fade(90)).child(dim().left(0).top(0).bottom(0).w(WIDTH - LINE)))
      .child(div().absolute().right(0).top(S).bottom(S).w(WIDTH).child(fade(270)).child(dim().right(0).top(0).bottom(0).w(WIDTH - LINE)));
    const corners = around()
      .child(corner("tl").top(0).left(0)).child(corner("tr").top(0).right(0))
      .child(corner("bl").bottom(0).left(0)).child(corner("br").bottom(0).right(0));
    return v_flex().relative().w_full().child(band).child(card).child(corners);
  }
}
