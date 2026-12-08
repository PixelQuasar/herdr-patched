import { View, div, svg } from "gpui-kit";
import { v_flex } from "gpui-base";
import { theme, run, layout, updates, props, spaces } from "herdr";
import { bar } from "./c3-look.js"; // ANIM-REDRAW:

const STACK = "app-screens";
const SCREENS = [
  { id: "screen-sessions", icon: "layers", tip: "Sessions" },
  { id: "screen-archived", icon: "archive", tip: "Archived" },
  { id: "screen-usage", icon: "mods/activity-bar/chart.svg", tip: "Usage" },
];

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const show = (id) => run("layout.select", { stack: STACK, child: id });

const activeTab = () => {
  const space = spaces().find((x) => x.active);
  return `${space?.id}/${space?.tabs?.find((x) => x.active)?.id}`;
};

export default class ActivityBar extends View {
  init(_props, cx) {
    if (props()?.spacer) return;
    this.tab = activeTab();
    cx.timer.every(1000, () => {
      const tab = activeTab();
      if (tab === this.tab) return;
      this.tab = tab;
      if ((find(layout(), STACK)?.active ?? SCREENS[0].id) !== SCREENS[0].id) show(SCREENS[0].id);
    });
  }

  item(t, id, icon, tip, on, dot = false, action = () => show(id)) {
    return div()
      .id(id)
      .relative()
      .w_full()
      .h(44)
      .flex()
      .items_center()
      .justify_center()
      .cursor_pointer()
      .tooltip(tip)
      .text_color(on ? t.foreground : t.dim)
      .hover((s) => s.text_color(t.foreground))
      .on_click(() => action())
      .when(on, (el) => el.child(div().absolute().left(0).top(10).bottom(10).w(2).child(bar(180)))) // ANIM-REDRAW:
      .child(svg(icon.includes("/") ? icon : `mods/workspace-chrome/${icon}.svg`).size(20))
      .when(dot, (el) => el.child(div().absolute().top(10).right(12).size(6).rounded_full().bg(t.accent)));
  }

  render() {
    const t = theme();
    if (props()?.spacer) return div().size_full().bg(props()?.chrome ? t.chrome : t.background);
    const active = find(layout(), STACK)?.active ?? SCREENS[0].id;
    return v_flex()
      .size_full()
      .bg(t.chrome)
      .children(SCREENS.map((s) => this.item(t, s.id, s.icon, s.tip, active === s.id)))
      .child(div().flex_1())
      .child(this.item(t, "open-settings", "settings", "Settings", false, Boolean(updates().app.ready), () => run("app.settings")))
      .child(div().h(8).flex_none());
  }
}
