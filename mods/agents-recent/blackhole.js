// ANIM-REDRAW: the "black hole" working spinner: a dark empty middle in a whole thin
// ring, shading from orange to raspberry, with two wide yellow glints where they meet
// and a soft warm glow round it, turning slowly. Three one-color layers
// (blackhole-v10-*.svg beside this file) turn together in the window's scene: a step is a
// present, never a render. Hosts without spin options turn it the old way. The glow
// spills AURA px past the spinner's box without changing its layout size. Each layer is
// OVER times the spinner and is clipped to the glow's box: a turned sprite's edge
// samples its atlas neighbours, and even at 45° that edge stays clear of the box's
// corners. The file names carry a version: a running window keeps an svg it has drawn
// by path, so new art needs a new name. Same file in each mod using it.
import { div, svg } from "gpui-kit";

const LAYERS = "mods/agents-recent/blackhole-v10";
const YELLOW = "#FFE4FA";
const ORANGE = "#E879F9";
const RASPBERRY = "#F0377A";
const TURN = 2400;
const FPS = 10;
const AURA = 3;
const OVER = 2.6;

let hostPaces;

/** The spinner, `size` px square; its glow spills AURA px further. */
export function blackhole(size = 12) {
  hostPaces ??= svg(`${LAYERS}-orange.svg`).spin.length >= 2;
  const edge = (size * OVER - size) / 2 - AURA;
  const layer = (name, color) => {
    const el = svg(`${LAYERS}-${name}.svg`).absolute().top(-edge).left(-edge).size(size * OVER).text_color(color);
    return hostPaces ? el.spin(TURN, { scale: 1, fps: FPS }) : el.spin(TURN);
  };
  const glow = div().absolute().top(-AURA).left(-AURA).size(size + 2 * AURA).overflow_hidden();
  return div().flex_none().relative().size(size).child(glow.child(layer("orange", ORANGE)).child(layer("raspberry", RASPBERRY)).child(layer("yellow", YELLOW)));
}
