// Pictures open over the chat instead of in Preview. Pinch, ⌘/Ctrl+scroll or the
// buttons zoom; drag or scroll pans; a double click toggles fit and 2.5×. Esc, Close
// or a click beside the picture closes it; "Open in Preview" stays one click away.
import { div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { openFile } from "../platform.js";

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|tiff?|svg)$/i;
const MIN = 1;
const MAX = 12;

/** Whether a clicked link is a picture on this machine. */
export const isLocalImage = (url) => typeof url === "string" && /^(\/|file:\/\/)/.test(url) && IMAGE.test(url.split(/[?#]/)[0]);

/** The local path a picture link points at. */
export const localPath = (url) => decodeURI(url.replace(/^file:\/\//, ""));

/** One open picture `{ rel, abs, w, h }`: its zoom (1 = fitted) and pan. */
export class ImageViewer {
  /** `box`: the stage's size, if known, so the first frame is fitted already. */
  constructor(pic, box = null, focus = null) {
    this.pic = pic;
    this.focus = focus;
    this.zoom = 1;
    this.x = 0;
    this.y = 0;
    this.box = box;
    this.drag = null;
  }

  fit() {
    if (!this.box) return 1;
    return Math.min(1, this.box.width / this.pic.w, this.box.height / this.pic.h);
  }

  clamp() {
    if (!this.box) return;
    const k = this.fit() * this.zoom;
    const mx = Math.max(0, (this.pic.w * k - this.box.width) / 2), my = Math.max(0, (this.pic.h * k - this.box.height) / 2);
    this.x = Math.min(mx, Math.max(-mx, this.x));
    this.y = Math.min(my, Math.max(-my, this.y));
  }

  /** Zooms to `zoom`, keeping the point `at` (local to the box) where it is. */
  zoomTo(zoom, at) {
    const z = Math.min(MAX, Math.max(MIN, zoom));
    const r = z / this.zoom;
    if (at && this.box) {
      const px = at.x - this.box.width / 2, py = at.y - this.box.height / 2;
      this.x = px - (px - this.x) * r;
      this.y = py - (py - this.y) * r;
    } else {
      this.x *= r;
      this.y *= r;
    }
    this.zoom = z;
    this.clamp();
  }

  pan(dx, dy) {
    this.x += dx;
    this.y += dy;
    this.clamp();
  }

  /** The viewer over the whole chat; `close(cx)` hides it. */
  render(t, close) {
    const k = this.fit() * this.zoom;
    const w = Math.max(1, Math.round(this.pic.w * k)), h = Math.max(1, Math.round(this.pic.h * k));
    const bw = this.box?.width ?? 0, bh = this.box?.height ?? 0;
    const button = (id, text, action) => div().id(id).px(10).py(5).rounded(8).cursor_pointer().text_size(12)
      .bg(t.raised).text_color(t.foreground).border_1().border_color(t.border).hover((s) => s.opacity(0.85))
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); cx.notify(); }).child(text);
    const local = (e) => e.local_position ?? null;
    const stage = div().id("image-viewer-stage").relative().flex_1().min_h(0).w_full().overflow_hidden()
      .when(this.zoom > 1, (el) => (this.drag ? el.cursor_grabbing() : el.cursor_grab()))
      .on_size_change((size) => { this.box = size; this.clamp(); })
      .on_click((_e, cx) => cx.stop_propagation())
      .on_pinch((e, cx) => { this.zoomTo(this.zoom * (1 + e.delta), local(e)); cx.stop_propagation(); cx.notify(); })
      .on_scroll_wheel((e, cx) => {
        if (e.modifiers.platform || e.modifiers.control) this.zoomTo(this.zoom * Math.exp(-e.delta.y / 200), local(e));
        else this.pan(e.delta.x, e.delta.y);
        cx.stop_propagation();
        cx.notify();
      })
      .on_mouse_down("left", (e, cx) => {
        const p = local(e);
        const beside = Boolean(p) && (p.x < (bw - w) / 2 + this.x || p.x > (bw + w) / 2 + this.x || p.y < (bh - h) / 2 + this.y || p.y > (bh + h) / 2 + this.y);
        if (e.click_count === 2 && !beside) { this.zoomTo(this.zoom > 1 ? 1 : 2.5, p); this.drag = null; }
        else this.drag = { x: e.position.x, y: e.position.y, beside, moved: false };
        cx.notify();
      })
      .on_mouse_move((e, cx) => {
        if (!this.drag) return;
        if (e.pressed_button !== "left") { this.drag = null; return cx.notify(); }
        const dx = e.position.x - this.drag.x, dy = e.position.y - this.drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) this.drag.moved = true;
        this.pan(dx, dy);
        this.drag.x = e.position.x;
        this.drag.y = e.position.y;
        cx.notify();
      })
      .on_mouse_up("left", (_e, cx) => {
        const shut = this.drag?.beside && !this.drag.moved;
        this.drag = null;
        if (shut) close(cx);
        cx.notify();
      })
      .when(Boolean(this.box), (el) => el.child(image(this.pic.rel).absolute()
        .left(Math.round((bw - w) / 2 + this.x)).top(Math.round((bh - h) / 2 + this.y)).w(w).h(h)));
    return v_flex().id("image-viewer").absolute().inset_0().p(24).gap(12).items_center()
      .bg(t.background).on_click((_e, cx) => close(cx))
      .when(Boolean(this.focus), (el) => el.track_focus(this.focus))
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); close(cx); } })
      .on_scroll_wheel((_e, cx) => cx.stop_propagation()).on_pinch((_e, cx) => cx.stop_propagation())
      .child(stage)
      .child(h_flex().flex_none().gap(8).items_center()
        .child(button("image-viewer-out", "−", () => this.zoomTo(this.zoom / 1.5)))
        .child(button("image-viewer-fit", `${Math.round(k * 100)}%`, () => this.zoomTo(1)))
        .child(button("image-viewer-in", "+", () => this.zoomTo(this.zoom * 1.5)))
        .child(button("image-viewer-preview", "Open in Preview", (cx) => { close(cx); openFile(this.pic.abs); }))
        .child(button("image-viewer-close", "Close", (cx) => close(cx))));
  }
}
